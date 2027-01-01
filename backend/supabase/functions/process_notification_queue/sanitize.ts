/**
 * Sanitize error strings before logging or persisting so phone numbers,
 * coordinates, or URL query tokens are not leaked.
 */
export function sanitizeErrorMessage(message: string): string {
    return message
        .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[REDACTED_QUERY]")
        .replace(
            /([?&](?:token|key|secret|auth|sig|signature|apikey|access_token)=)[^&\s]+/gi,
            "$1[REDACTED]",
        )
        .replace(/\+?\d[\d\s\-()]{6,}\d/g, "[REDACTED_PHONE]")
        .replace(/-?\d{1,3}\.\d{3,}/g, "[REDACTED_COORD]")
        .slice(0, 500);
}
