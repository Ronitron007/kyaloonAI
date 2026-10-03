// Spec 1 section 5: structured errors for the direct route. No body ever holds a token.
export function directErrorResponse(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  headers: Record<string, string> = {},
  requestId: string = crypto.randomUUID(),
): Response {
  return new Response(JSON.stringify({ error: { code, message, retryable }, request_id: requestId }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}
