// Vite import forms that the contract tests use. Vitest resolves them at transform time.
declare module '*?raw' {
  const content: string;
  export default content;
}

interface ImportMeta {
  glob<T>(pattern: string, options: { eager: true; import: 'default' }): Record<string, T>;
  glob<T>(pattern: string, options: { eager: true; import: 'default'; query: '?raw' }): Record<string, T>;
}
