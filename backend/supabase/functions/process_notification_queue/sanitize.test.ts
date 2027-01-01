import { sanitizeErrorMessage } from "./sanitize.ts";

function assertEquals(actual: string, expected: string): void {
    if (actual !== expected) {
        throw new Error(`Expected "${expected}", got "${actual}"`);
    }
}

Deno.test("redacts full URL query strings", () => {
    const input =
        "Request failed for https://n8n.example.com/webhook/aers?token=secret123&env=prod";
    const output = sanitizeErrorMessage(input);
    assertEquals(
        output,
        "Request failed for https://n8n.example.com/webhook/aers?[REDACTED_QUERY]",
    );
});

Deno.test("redacts standalone sensitive query parameters", () => {
    const input = "Upstream error at /hook?apikey=abc123&secret=xyz789";
    const output = sanitizeErrorMessage(input);
    assertEquals(
        output,
        "Upstream error at /hook?apikey=[REDACTED]&secret=[REDACTED]",
    );
});

Deno.test("redacts phone numbers", () => {
    const input = "Call failed for +91 98765-43210 and 9876543210";
    const output = sanitizeErrorMessage(input);
    assertEquals(
        output,
        "Call failed for [REDACTED_PHONE] and [REDACTED_PHONE]",
    );
});

Deno.test("redacts latitude and longitude coordinates", () => {
    const input = "Location error near 12.9716, -77.5946";
    const output = sanitizeErrorMessage(input);
    assertEquals(
        output,
        "Location error near [REDACTED_COORD], [REDACTED_COORD]",
    );
});
