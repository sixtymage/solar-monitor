using System.Globalization;

namespace SolarMonitor.Api;

/// <summary>
/// The site's local time. The containers run with <c>TZ</c> from <c>.env</c>, so the process's local
/// zone is the house's zone; days and dates in the API are local days, not UTC days.
/// </summary>
public static class LocalTime
{
    /// <summary>The zone's IANA name, which is what PostgreSQL's <c>AT TIME ZONE</c> needs.</summary>
    public static string IanaId(TimeZoneInfo zone)
    {
        if (zone.HasIanaId)
        {
            return zone.Id;
        }

        return TimeZoneInfo.TryConvertWindowsIdToIanaId(zone.Id, out var iana) ? iana : "UTC";
    }

    public static DateOnly Today(DateTimeOffset now, TimeZoneInfo zone) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(now, zone).DateTime);

    /// <summary>Local midnight at the start of <paramref name="date"/>, as a UTC instant.</summary>
    public static DateTimeOffset StartOfDay(DateOnly date, TimeZoneInfo zone) =>
        FromLocal(date.ToDateTime(TimeOnly.MinValue, DateTimeKind.Unspecified), zone);

    /// <summary>
    /// <c>2026-11-22</c> is local midnight. Anything else must parse as a date and time; one without
    /// an offset or <c>Z</c> is local time.
    /// </summary>
    public static bool TryParseInstant(string? text, TimeZoneInfo zone, out DateTimeOffset value)
    {
        value = default;
        if (string.IsNullOrWhiteSpace(text))
        {
            return false;
        }

        if (DateOnly.TryParseExact(text, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
        {
            value = StartOfDay(date, zone);
            return true;
        }

        if (!DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed))
        {
            return false;
        }

        var hasOffset = text.EndsWith('Z') || text.EndsWith('z') || HasNumericOffset(text);
        value = hasOffset
            ? parsed.ToUniversalTime()
            : FromLocal(DateTime.SpecifyKind(parsed.DateTime, DateTimeKind.Unspecified), zone);
        return true;
    }

    private static DateTimeOffset FromLocal(DateTime local, TimeZoneInfo zone)
    {
        // A local time skipped by a daylight-saving jump doesn't exist; take the first one after it.
        while (zone.IsInvalidTime(local))
        {
            local = local.AddMinutes(30);
        }

        return new DateTimeOffset(TimeZoneInfo.ConvertTimeToUtc(local, zone), TimeSpan.Zero);
    }

    // "…T10:00+02:00" or "…T10:00-0300": a sign after the time part.
    private static bool HasNumericOffset(string text)
    {
        var t = text.IndexOf('T', StringComparison.OrdinalIgnoreCase);
        if (t < 0)
        {
            t = text.IndexOf(' ', StringComparison.Ordinal);
        }

        return t >= 0 && text.AsSpan(t).IndexOfAny('+', '-') >= 0;
    }
}
