namespace SolarMonitor.Api;

/// <summary>The six lifetime energy counters, kWh.</summary>
public sealed record Counters(
    double? Pv, double? Load, double? GridBuy, double? GridSell, double? BatteryCharge, double? BatteryDischarge);

/// <summary>One inverter's readings on one local day, as the database aggregates them.</summary>
public sealed record CounterDay(
    short InverterId, DateOnly Date, Counters First, Counters Last, int? SocMin, int? SocMax,
    DateTimeOffset FirstReading, DateTimeOffset LastReading, long Readings);

/// <summary>Energy, kWh. Grid figures are this inverter's phase only: not netted across phases.</summary>
public sealed record Energy(
    double? Pv, double? Load, double? GridBuy, double? GridSell, double? BatteryCharge, double? BatteryDischarge);

public sealed record InverterDay(
    string Name, string Serial, Energy Energy, int? SocMin, int? SocMax,
    long Readings, DateTimeOffset FirstReading, DateTimeOffset LastReading);

/// <summary>
/// <paramref name="Total"/> sums the inverters. Its grid figures are the sum of each phase's, which
/// is more than a meter that nets the phases would show.
/// </summary>
public sealed record Day(DateOnly Date, List<InverterDay> Inverters, Energy Total, int? SocMin, int? SocMax);

/// <summary>
/// Daily energy per inverter from the inverters' own lifetime counters, not from integrating power.
/// A day's energy is its last counter value minus the previous day's last, so nothing is lost
/// between readings, and energy during a gap in the logging lands on the day the readings resume
/// (<see cref="InverterDay.FirstReading"/> shows it). With no reading on the previous day, it is
/// the day's last minus its first.
/// </summary>
public static class DailyEnergy
{
    /// <param name="rows">Every inverter's day rows, from the day before <paramref name="from"/>.</param>
    /// <param name="inverters">Name and serial by inverter id.</param>
    public static List<Day> Compute(
        IEnumerable<CounterDay> rows, IReadOnlyDictionary<short, (string Name, string Serial)> inverters,
        DateOnly from, DateOnly to, TimeZoneInfo zone)
    {
        var byKey = rows.ToDictionary(r => (r.InverterId, r.Date));
        var expected = byKey.Keys.Select(k => k.InverterId).Distinct().Count();
        var days = new List<Day>();

        foreach (var date in byKey.Keys.Select(k => k.Date).Where(d => d >= from && d <= to).Distinct().Order())
        {
            var list = new List<InverterDay>();
            foreach (var row in byKey.Values.Where(r => r.Date == date))
            {
                byKey.TryGetValue((row.InverterId, date.AddDays(-1)), out var previous);
                var (name, serial) = inverters.TryGetValue(row.InverterId, out var i) ? i : ($"#{row.InverterId}", "");
                list.Add(new InverterDay(
                    name, serial, Difference(row, previous?.Last), row.SocMin, row.SocMax, row.Readings,
                    TimeZoneInfo.ConvertTime(row.FirstReading, zone), TimeZoneInfo.ConvertTime(row.LastReading, zone)));
            }

            list.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
            days.Add(new Day(
                date, list, Sum(list.Select(x => x.Energy).ToList(), expected),
                list.Min(x => x.SocMin), list.Max(x => x.SocMax)));
        }

        return days;
    }

    private static Energy Difference(CounterDay day, Counters? previousLast)
    {
        return new Energy(
            Diff(day.Last.Pv, previousLast?.Pv, day.First.Pv),
            Diff(day.Last.Load, previousLast?.Load, day.First.Load),
            Diff(day.Last.GridBuy, previousLast?.GridBuy, day.First.GridBuy),
            Diff(day.Last.GridSell, previousLast?.GridSell, day.First.GridSell),
            Diff(day.Last.BatteryCharge, previousLast?.BatteryCharge, day.First.BatteryCharge),
            Diff(day.Last.BatteryDischarge, previousLast?.BatteryDischarge, day.First.BatteryDischarge));

        // A negative difference means the counter was reset or misread: unknown, not negative energy.
        static double? Diff(double? last, double? previous, double? first)
        {
            var baseline = previous ?? first;
            if (last is null || baseline is null || last < baseline)
            {
                return null;
            }

            return Math.Round(last.Value - baseline.Value, 1);
        }
    }

    private static Energy Sum(List<Energy> e, int expected) => new(
        Add(e.Select(x => x.Pv), expected), Add(e.Select(x => x.Load), expected),
        Add(e.Select(x => x.GridBuy), expected), Add(e.Select(x => x.GridSell), expected),
        Add(e.Select(x => x.BatteryCharge), expected), Add(e.Select(x => x.BatteryDischarge), expected));

    // Unknown if an inverter is missing that day or its figure is unknown: a partial sum would read
    // as a real total.
    private static double? Add(IEnumerable<double?> values, int expected)
    {
        var list = values.ToList();
        return list.Count < expected || list.Any(v => v is null) ? null : Math.Round(list.Sum(v => v!.Value), 1);
    }
}
