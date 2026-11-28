using SolarMonitor.Api;

namespace SolarMonitor.Core.Tests;

public class ApiTests
{
    // UTC+2 all year, no daylight saving: the site's zone, but nothing here depends on the site.
    private static readonly TimeZoneInfo Sast = TimeZoneInfo.FindSystemTimeZoneById("Africa/Johannesburg");
    private static readonly DateTimeOffset Now = new(2026, 11, 28, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void IanaId_is_what_postgres_understands()
    {
        Assert.Equal("Africa/Johannesburg", LocalTime.IanaId(Sast));
    }

    [Theory]
    [InlineData("2026-11-22", "2026-11-21T22:00:00Z")]            // a bare date is local midnight
    [InlineData("2026-11-22T10:00", "2026-11-22T08:00:00Z")]      // no offset: local time
    [InlineData("2026-11-22T10:00:00Z", "2026-11-22T10:00:00Z")]
    [InlineData("2026-11-22T10:00+01:00", "2026-11-22T09:00:00Z")]
    public void TryParseInstant_reads_dates_and_times(string text, string expectedUtc)
    {
        Assert.True(LocalTime.TryParseInstant(text, Sast, out var value));
        Assert.Equal(DateTimeOffset.Parse(expectedUtc, System.Globalization.CultureInfo.InvariantCulture), value);
        Assert.Equal(TimeSpan.Zero, value.Offset);   // Npgsql only writes UTC to timestamptz
    }

    [Theory]
    [InlineData("")]
    [InlineData("yesterday")]
    [InlineData("2026-13-01")]
    public void TryParseInstant_rejects_nonsense(string text)
    {
        Assert.False(LocalTime.TryParseInstant(text, Sast, out _));
    }

    [Fact]
    public void Today_is_the_local_date()
    {
        // 23:30 UTC on the 27th is already the 28th in SAST.
        Assert.Equal(new DateOnly(2026, 11, 28), LocalTime.Today(new DateTimeOffset(2026, 11, 27, 23, 30, 0, TimeSpan.Zero), Sast));
    }

    [Fact]
    public void History_defaults_to_the_last_24_hours_at_two_minutes()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, null, null, null, null, out var w));
        Assert.Equal(Now.AddHours(-24), w.Start);
        Assert.Equal(Now, w.End);
        Assert.Equal(120, w.BucketSeconds);
    }

    [Fact]
    public void History_takes_local_dates_both_inclusive()
    {
        // One day, as in /api/daily: from and to the same date.
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, null, "2026-11-22", "2026-11-22", 60, out var w));
        Assert.Equal(DateTimeOffset.Parse("2026-11-21T22:00:00Z", System.Globalization.CultureInfo.InvariantCulture), w.Start);
        Assert.Equal(TimeSpan.FromDays(1), w.End - w.Start);
        Assert.Equal(60, w.BucketSeconds);
    }

    [Fact]
    public void History_to_with_a_time_is_exclusive()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, null, "2026-11-22", "2026-11-23T00:00", 60, out var w));
        Assert.Equal(TimeSpan.FromDays(1), w.End - w.Start);
    }

    [Fact]
    public void History_from_alone_runs_to_now()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, 1, "2026-11-22", null, null, out var w));
        Assert.Equal(Now, w.End);   // `hours` is ignored when from is given
    }

    [Fact]
    public void History_keeps_a_week_at_one_minute()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, 168, null, null, 60, out var w));
        Assert.Equal(60, w.BucketSeconds);   // 10 080 points, under the cap
    }

    [Fact]
    public void History_raises_the_bucket_for_long_ranges()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, null, "2026-09-01", "2026-11-30", 10, out var w));
        Assert.True((w.End - w.Start).TotalSeconds / w.BucketSeconds <= HistoryWindow.MaxPoints);
        Assert.Equal(0, w.BucketSeconds % 60);
    }

    [Fact]
    public void History_buckets_start_at_local_midnight()
    {
        // The last 24 hours from 12:00 SAST: buckets count from midnight that morning, not from
        // 12:00, and not from UTC midnight (02:00 SAST).
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, 24, null, null, 86_400, out var w));
        Assert.Equal(DateTimeOffset.Parse("2026-11-26T22:00:00Z", System.Globalization.CultureInfo.InvariantCulture), w.Origin);
        Assert.Equal(86_400, w.BucketSeconds);
    }

    [Fact]
    public void History_covers_a_year_in_daily_buckets()
    {
        Assert.Null(HistoryWindow.TryResolve(Now, Sast, null, "2026-01-01", "2026-12-31", 86_400, out var w));
        Assert.Equal(365, (w.End - w.Start).TotalDays);
        Assert.Equal(86_400, w.BucketSeconds);
    }

    [Theory]
    [InlineData("2026-11-23", "2026-11-22", "before")]
    [InlineData("2025-01-01", "2026-12-01", "At most")]
    [InlineData("soon", null, "from:")]
    public void History_rejects_bad_ranges(string from, string? to, string message)
    {
        var error = HistoryWindow.TryResolve(Now, Sast, null, from, to, null, out _);
        Assert.NotNull(error);
        Assert.Contains(message, error);
    }

    private static readonly Dictionary<short, (string Name, string Serial)> Inverters = new()
    {
        [1] = ("INV 1", "111"),
        [2] = ("INV 2", "222"),
    };

    private static CounterDay Row(short id, int day, double first, double last) => new(
        id, new DateOnly(2026, 11, day),
        new Counters(first, first, first, first, first, first),
        new Counters(last, last, last, last, last, last),
        40, 100,
        new DateTimeOffset(2026, 11, day, 0, 0, 0, TimeSpan.FromHours(2)),
        new DateTimeOffset(2026, 11, day, 23, 59, 50, TimeSpan.FromHours(2)),
        8640);

    [Fact]
    public void Daily_uses_the_previous_days_last_value_as_the_baseline()
    {
        // The 22nd is the lead-in day; its last value (110) is the 23rd's baseline, not the 23rd's
        // own first value (110.5), so the energy between the two readings isn't lost.
        var days = DailyEnergy.Compute(
            [Row(1, 22, 100, 110), Row(1, 23, 110.5, 125)], Inverters,
            new DateOnly(2026, 11, 23), new DateOnly(2026, 11, 23), Sast);

        var day = Assert.Single(days);
        Assert.Equal(new DateOnly(2026, 11, 23), day.Date);
        Assert.Equal(15, Assert.Single(day.Inverters).Energy.Pv);
    }

    [Fact]
    public void Daily_falls_back_to_the_days_own_first_value()
    {
        // No reading on the 24th: the 25th mustn't take the 23rd's value as its baseline.
        var days = DailyEnergy.Compute(
            [Row(1, 23, 100, 110), Row(1, 25, 130, 142)], Inverters,
            new DateOnly(2026, 11, 23), new DateOnly(2026, 11, 25), Sast);

        Assert.Equal([10.0, 12.0], days.Select(d => d.Inverters[0].Energy.Pv!.Value));
    }

    [Fact]
    public void Daily_reports_a_counter_that_went_backwards_as_unknown()
    {
        var days = DailyEnergy.Compute(
            [Row(1, 22, 100, 110), Row(1, 23, 0, 3)], Inverters,
            new DateOnly(2026, 11, 23), new DateOnly(2026, 11, 23), Sast);

        Assert.Null(days[0].Inverters[0].Energy.Pv);
    }

    [Fact]
    public void Daily_totals_sum_the_inverters_and_go_unknown_when_one_is_missing()
    {
        var days = DailyEnergy.Compute(
            [Row(2, 23, 50, 70), Row(1, 23, 100, 110), Row(1, 24, 110, 118)], Inverters,
            new DateOnly(2026, 11, 23), new DateOnly(2026, 11, 24), Sast);

        Assert.Equal(["INV 1", "INV 2"], days[0].Inverters.Select(i => i.Name));   // sorted by name
        Assert.Equal(30, days[0].Total.Pv);
        Assert.Null(days[1].Total.Pv);   // INV 2 has no readings on the 24th
        Assert.Equal(8, days[1].Inverters[0].Energy.Pv);
    }

    [Fact]
    public void Daily_shows_reading_times_in_local_time()
    {
        var days = DailyEnergy.Compute(
            [Row(1, 23, 100, 110)], Inverters, new DateOnly(2026, 11, 23), new DateOnly(2026, 11, 23), Sast);

        Assert.Equal(TimeSpan.FromHours(2), days[0].Inverters[0].FirstReading.Offset);
    }
}
