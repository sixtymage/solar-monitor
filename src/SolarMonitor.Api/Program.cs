using System.Text.Json.Serialization;
using Npgsql;
using SolarMonitor.Api;

var builder = WebApplication.CreateBuilder(args);

var connectionString = builder.Configuration.GetConnectionString("SolarMonitor")
    ?? throw new InvalidOperationException("ConnectionStrings:SolarMonitor is not set.");
builder.Services.AddSingleton(NpgsqlDataSource.Create(connectionString));

var app = builder.Build();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/health", () => Results.Ok("ok"));

// Latest reading per inverter (from the last 15 minutes) plus whole-house totals.
// Battery voltage and state of charge are bus-wide, so they're not summed; battery power is per
// inverter (each one's own DC flow into the shared bank), so it is.
app.MapGet("/api/live", async (NpgsqlDataSource db, CancellationToken ct) =>
{
    const string sql = """
        SELECT DISTINCT ON (r.inverter_id)
               i.name, i.serial, r.time, r.running_state,
               r.pv1_w + r.pv2_w, r.pv1_v, r.grid_v, r.grid_w, r.load_w, r.inverter_w,
               r.batt_v, r.batt_w, r.batt_soc, r.batt_temp_c, r.dc_temp_c, r.ac_temp_c,
               r.pv_today_kwh, r.load_today_kwh, r.grid_buy_today_kwh, r.grid_sell_today_kwh,
               r.batt_chg_today_kwh, r.batt_dis_today_kwh
        FROM reading r JOIN inverter i ON i.id = r.inverter_id
        WHERE r.time > now() - interval '15 minutes'
        ORDER BY r.inverter_id, r.time DESC
        """;
    await using var cmd = db.CreateCommand(sql);
    await using var rd = await cmd.ExecuteReaderAsync(ct);

    var phases = new List<Phase>();
    while (await rd.ReadAsync(ct))
    {
        phases.Add(new Phase(
            Name: rd.GetString(0), Serial: rd.GetString(1),
            Time: rd.GetFieldValue<DateTimeOffset>(2), RunningState: rd.GetInt16(3),
            PvW: rd.GetInt32(4), Pv1V: R(rd.GetFloat(5)), GridV: R(rd.GetFloat(6)), GridW: rd.GetInt32(7),
            LoadW: rd.GetInt32(8), InverterW: rd.GetInt32(9),
            BatteryV: R(rd.GetFloat(10), 2), BatteryW: rd.GetInt32(11), BatterySoc: rd.GetInt16(12),
            BatteryTempC: rd.IsDBNull(13) ? null : R(rd.GetFloat(13)),
            DcTempC: R(rd.GetFloat(14)), AcTempC: R(rd.GetFloat(15)),
            Today: new Energy(R(rd.GetFloat(16)), R(rd.GetFloat(17)), R(rd.GetFloat(18)), R(rd.GetFloat(19)),
                R(rd.GetFloat(20)), R(rd.GetFloat(21)))));
    }

    if (phases.Count == 0)
    {
        return Results.Ok(new { phases, total = (object?)null });
    }

    phases.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
    var total = new Total(
        Time: phases.Min(p => p.Time),
        PvW: phases.Sum(p => p.PvW),
        LoadW: phases.Sum(p => p.LoadW),
        GridW: phases.Sum(p => p.GridW),
        BatteryW: phases.Sum(p => p.BatteryW),
        BatterySoc: phases.Max(p => p.BatterySoc),
        BatteryV: Math.Round(phases.Average(p => p.BatteryV), 2),
        BatteryTempC: phases.Select(p => p.BatteryTempC).FirstOrDefault(t => t is not null),
        Today: new Energy(
            Sum(phases, p => p.Today.Pv), Sum(phases, p => p.Today.Load),
            Sum(phases, p => p.Today.GridBuy), Sum(phases, p => p.Today.GridSell),
            Sum(phases, p => p.Today.BatteryCharge), Sum(phases, p => p.Today.BatteryDischarge)));

    return Results.Ok(new { phases, total });
});

// Series, columnar for uPlot. Whole house: each inverter's average per bucket, summed across
// inverters; state of charge is bus-wide, so it's the max, not a sum. perInverter=true adds each
// inverter's own series, aligned to the same `t`. The range is the last `hours` (the page's use) or
// from..to; see HistoryWindow.
app.MapGet("/api/history", async (NpgsqlDataSource db, CancellationToken ct,
    int? hours, string? from, string? to, int? bucketSeconds, bool perInverter = false) =>
{
    var zone = TimeZoneInfo.Local;
    var error = HistoryWindow.TryResolve(DateTimeOffset.UtcNow, zone, hours, from, to, bucketSeconds, out var w);
    if (error is not null)
    {
        return Results.Problem(error, statusCode: StatusCodes.Status400BadRequest);
    }

    var inverters = await LoadInverters(db, ct);

    const string sql = """
        SELECT extract(epoch FROM time_bucket(make_interval(secs => @bucket), time, @origin))::bigint, inverter_id,
               avg(pv1_w + pv2_w)::float8, avg(load_w)::float8, avg(grid_w)::float8,
               avg(batt_w)::float8, avg(batt_soc)::float8
        FROM reading
        WHERE time >= @start AND time < @end
        GROUP BY 1, 2
        ORDER BY 1, 2
        """;
    await using var cmd = db.CreateCommand(sql);
    cmd.Parameters.AddWithValue("bucket", (double)w.BucketSeconds);
    cmd.Parameters.AddWithValue("origin", w.Origin.UtcDateTime);
    cmd.Parameters.AddWithValue("start", w.Start.UtcDateTime);
    cmd.Parameters.AddWithValue("end", w.End.UtcDateTime);
    await using var rd = await cmd.ExecuteReaderAsync(ct);

    var house = new History(w.BucketSeconds, [], [], [], [], [], [], perInverter ? [] : null);

    // Every known inverter gets a series, all nulls if it has no data in the range, so a chart
    // always has the same lines.
    var own = perInverter
        ? inverters.ToDictionary(kv => kv.Key, kv => new InverterSeries(kv.Value.Name, kv.Value.Serial, [], [], [], []))
        : [];
    while (await rd.ReadAsync(ct))
    {
        var t = rd.GetInt64(0);
        if (house.T.Count == 0 || house.T[^1] != t)
        {
            house.T.Add(t);
            foreach (var list in new[] { house.Pv, house.Load, house.Grid, house.Battery, house.Soc })
            {
                list.Add(null);
            }

            foreach (var s in own.Values)
            {
                s.Pad(house.T.Count);
            }
        }

        var i = house.T.Count - 1;
        double? pv = Real(rd, 2), load = Real(rd, 3), grid = Real(rd, 4), batt = Real(rd, 5);
        house.Pv[i] = Plus(house.Pv[i], pv);
        house.Load[i] = Plus(house.Load[i], load);
        house.Grid[i] = Plus(house.Grid[i], grid);
        house.Battery[i] = Plus(house.Battery[i], batt);
        house.Soc[i] = Max(house.Soc[i], Real(rd, 6));

        if (perInverter)
        {
            var id = rd.GetInt16(1);
            if (!own.TryGetValue(id, out var s))
            {
                var (name, serial) = inverters.TryGetValue(id, out var inv) ? inv : ($"#{id}", "");
                s = new InverterSeries(name, serial, [], [], [], []);
                own[id] = s;
            }

            s.Pad(house.T.Count);
            s.Pv[i] = Round(pv);
            s.Load[i] = Round(load);
            s.Grid[i] = Round(grid);
            s.Battery[i] = Round(batt);
        }
    }

    foreach (var list in new[] { house.Pv, house.Load, house.Grid, house.Battery })
    {
        for (var i = 0; i < list.Count; i++)
        {
            list[i] = Round(list[i]);
        }
    }

    for (var i = 0; i < house.Soc.Count; i++)
    {
        house.Soc[i] = Round(house.Soc[i], 1);
    }

    foreach (var s in own.Values)
    {
        s.Pad(house.T.Count);
    }

    house.Inverters?.AddRange(own.Values.OrderBy(s => s.Name, StringComparer.Ordinal));
    return Results.Ok(house);
});

// Energy per inverter per local day, from the inverters' own lifetime counters: see DailyEnergy.
// from and to are local dates, both inclusive; the default is the last 7 days, today included.
app.MapGet("/api/daily", async (NpgsqlDataSource db, CancellationToken ct, DateOnly? from, DateOnly? to) =>
{
    const int maxDays = 366;
    var zone = TimeZoneInfo.Local;
    var last = to ?? LocalTime.Today(DateTimeOffset.UtcNow, zone);
    var first = from ?? last.AddDays(-6);
    if (first > last)
    {
        return Results.Problem("from must not be after to.", statusCode: StatusCodes.Status400BadRequest);
    }

    if (last.DayNumber - first.DayNumber >= maxDays)
    {
        return Results.Problem($"At most {maxDays} days at a time.", statusCode: StatusCodes.Status400BadRequest);
    }

    var inverters = await LoadInverters(db, ct);

    // From the day before `first`: its last counter values are `first`'s baseline.
    const string sql = """
        SELECT inverter_id, (time AT TIME ZONE @tz)::date,
               first(pv_total_kwh, time)        FILTER (WHERE pv_total_kwh IS NOT NULL),
               first(load_total_kwh, time)      FILTER (WHERE load_total_kwh IS NOT NULL),
               first(grid_buy_total_kwh, time)  FILTER (WHERE grid_buy_total_kwh IS NOT NULL),
               first(grid_sell_total_kwh, time) FILTER (WHERE grid_sell_total_kwh IS NOT NULL),
               first(batt_chg_total_kwh, time)  FILTER (WHERE batt_chg_total_kwh IS NOT NULL),
               first(batt_dis_total_kwh, time)  FILTER (WHERE batt_dis_total_kwh IS NOT NULL),
               last(pv_total_kwh, time)         FILTER (WHERE pv_total_kwh IS NOT NULL),
               last(load_total_kwh, time)       FILTER (WHERE load_total_kwh IS NOT NULL),
               last(grid_buy_total_kwh, time)   FILTER (WHERE grid_buy_total_kwh IS NOT NULL),
               last(grid_sell_total_kwh, time)  FILTER (WHERE grid_sell_total_kwh IS NOT NULL),
               last(batt_chg_total_kwh, time)   FILTER (WHERE batt_chg_total_kwh IS NOT NULL),
               last(batt_dis_total_kwh, time)   FILTER (WHERE batt_dis_total_kwh IS NOT NULL),
               min(batt_soc), max(batt_soc), min(time), max(time), count(*)
        FROM reading
        WHERE time >= @start AND time < @end
        GROUP BY 1, 2
        ORDER BY 1, 2
        """;
    await using var cmd = db.CreateCommand(sql);
    cmd.Parameters.AddWithValue("tz", LocalTime.IanaId(zone));
    cmd.Parameters.AddWithValue("start", LocalTime.StartOfDay(first.AddDays(-1), zone).UtcDateTime);
    cmd.Parameters.AddWithValue("end", LocalTime.StartOfDay(last.AddDays(1), zone).UtcDateTime);
    await using var rd = await cmd.ExecuteReaderAsync(ct);

    var rows = new List<CounterDay>();
    while (await rd.ReadAsync(ct))
    {
        rows.Add(new CounterDay(
            InverterId: rd.GetInt16(0),
            Date: rd.GetFieldValue<DateOnly>(1),
            First: new Counters(Real(rd, 2), Real(rd, 3), Real(rd, 4), Real(rd, 5), Real(rd, 6), Real(rd, 7)),
            Last: new Counters(Real(rd, 8), Real(rd, 9), Real(rd, 10), Real(rd, 11), Real(rd, 12), Real(rd, 13)),
            SocMin: rd.IsDBNull(14) ? null : rd.GetInt16(14),
            SocMax: rd.IsDBNull(15) ? null : rd.GetInt16(15),
            FirstReading: rd.GetFieldValue<DateTimeOffset>(16),
            LastReading: rd.GetFieldValue<DateTimeOffset>(17),
            Readings: rd.GetInt64(18)));
    }

    var days = DailyEnergy.Compute(rows, inverters, first, last, zone);
    return Results.Ok(new Daily(LocalTime.IanaId(zone), first, last, days));
});

app.Run();

static double R(double v, int digits = 1) => Math.Round(v, digits);

static double Sum(List<Phase> phases, Func<Phase, double> f) => Math.Round(phases.Sum(f), 1);

static double? Real(NpgsqlDataReader rd, int i) => rd.IsDBNull(i) ? null : rd.GetDouble(i);

static double? Plus(double? a, double? b) => a is null ? b : b is null ? a : a + b;

static double? Max(double? a, double? b) => a is null ? b : b is null ? a : Math.Max(a.Value, b.Value);

static double? Round(double? v, int digits = 0) => v is null ? null : Math.Round(v.Value, digits);

static async Task<Dictionary<short, (string Name, string Serial)>> LoadInverters(NpgsqlDataSource db, CancellationToken ct)
{
    await using var cmd = db.CreateCommand("SELECT id, name, serial FROM inverter");
    await using var rd = await cmd.ExecuteReaderAsync(ct);
    var map = new Dictionary<short, (string Name, string Serial)>();
    while (await rd.ReadAsync(ct))
    {
        map[rd.GetInt16(0)] = (rd.GetString(1), rd.GetString(2));
    }

    return map;
}

internal sealed record Energy(double Pv, double Load, double GridBuy, double GridSell, double BatteryCharge,
    double BatteryDischarge);

internal sealed record Phase(
    string Name, string Serial, DateTimeOffset Time, int RunningState,
    int PvW, double Pv1V, double GridV, int GridW, int LoadW, int InverterW,
    double BatteryV, int BatteryW, int BatterySoc, double? BatteryTempC,
    double DcTempC, double AcTempC, Energy Today);

internal sealed record Total(
    DateTimeOffset Time, int PvW, int LoadW, int GridW, int BatteryW, int BatterySoc, double BatteryV,
    double? BatteryTempC, Energy Today);

// Series are null where a bucket has no data. Inverters is present only when asked for.
internal sealed record History(int BucketSeconds, List<long> T, List<double?> Pv, List<double?> Load,
    List<double?> Grid, List<double?> Battery, List<double?> Soc,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<InverterSeries>? Inverters);

internal sealed record InverterSeries(string Name, string Serial, List<double?> Pv, List<double?> Load,
    List<double?> Grid, List<double?> Battery)
{
    // An inverter first seen part-way through, or missing from a bucket, gets nulls there.
    public void Pad(int count)
    {
        foreach (var list in new[] { Pv, Load, Grid, Battery })
        {
            while (list.Count < count)
            {
                list.Add(null);
            }
        }
    }
}

internal sealed record Daily(string TimeZone, DateOnly From, DateOnly To, List<Day> Days);
