using System.Globalization;

namespace SolarMonitor.Api;

/// <summary>
/// The time range and bucket size for <c>/api/history</c>. Buckets are counted from
/// <paramref name="Origin"/>, local midnight on the first day, so hourly and daily buckets line up
/// with the house's clock rather than UTC's.
/// </summary>
public sealed record HistoryWindow(DateTimeOffset Start, DateTimeOffset End, int BucketSeconds, DateTimeOffset Origin)
{
    public const int DefaultHours = 24;
    public const int DefaultBucketSeconds = 120;
    public const int MaxDays = 366;
    public const int MaxBucketSeconds = 86_400;
    public const int MaxPoints = 20_000;

    /// <summary>
    /// Either the last <paramref name="hours"/> (the page's use), or <paramref name="from"/> to
    /// <paramref name="to"/>. Dates are local and both inclusive, as in <c>/api/daily</c>: a bare
    /// <paramref name="from"/> is that day's midnight, a bare <paramref name="to"/> the next day's.
    /// A date and time for <paramref name="to"/> is exclusive; it defaults to now. The bucket is
    /// raised if needed to keep the series under <see cref="MaxPoints"/>.
    /// </summary>
    /// <returns>Null on success, otherwise what's wrong with the request.</returns>
    public static string? TryResolve(
        DateTimeOffset now, TimeZoneInfo zone, int? hours, string? from, string? to, int? bucketSeconds,
        out HistoryWindow window)
    {
        window = new HistoryWindow(now, now, DefaultBucketSeconds, now);
        var span = TimeSpan.FromHours(Math.Clamp(hours ?? DefaultHours, 1, 24 * MaxDays));

        DateTimeOffset end = now.ToUniversalTime();
        if (DateOnly.TryParseExact(to, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var lastDay))
        {
            end = LocalTime.StartOfDay(lastDay.AddDays(1), zone);
        }
        else if (to is not null && !LocalTime.TryParseInstant(to, zone, out end))
        {
            return "to: expected a date (yyyy-MM-dd) or an ISO 8601 date and time.";
        }

        DateTimeOffset start = end - span;
        if (from is not null && !LocalTime.TryParseInstant(from, zone, out start))
        {
            return "from: expected a date (yyyy-MM-dd) or an ISO 8601 date and time.";
        }

        if (start >= end)
        {
            return "from must be before to.";
        }

        if (end - start > TimeSpan.FromDays(MaxDays))
        {
            return $"At most {MaxDays} days at a time.";
        }

        var bucket = Math.Clamp(bucketSeconds ?? DefaultBucketSeconds, 10, MaxBucketSeconds);
        var minimum = (int)Math.Ceiling((end - start).TotalSeconds / MaxPoints);
        if (minimum > bucket)
        {
            bucket = minimum < 60 ? minimum : (minimum + 59) / 60 * 60;
        }

        var origin = LocalTime.StartOfDay(LocalTime.Today(start, zone), zone);
        window = new HistoryWindow(start, end, bucket, origin);
        return null;
    }
}
