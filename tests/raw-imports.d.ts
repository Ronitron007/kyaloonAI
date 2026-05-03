// Vite-style `?raw` imports are inlined as text by vitest-pool-workers/transform.
declare module '*?raw' {
  const content: string;
  export default content;
}
