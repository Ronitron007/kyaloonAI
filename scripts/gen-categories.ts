// Supabase → src/llm/categories.gen.ts codegen.
//
// Usage:
//   pnpm gen:categories             # write src/llm/categories.gen.ts
//   pnpm gen:categories --check     # exit 1 if regenerating would change the file
//
// Env (write/check modes): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

export interface RawCategory {
    id: string;
    slug: string;
    name: string;
    is_combo: boolean;
    parent_category_ids: readonly string[];
    combo_display_name: string | null;
}

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export function transformCategories(raw: readonly RawCategory[]): Category[] {
    const uuidToSlug = new Map<string, string>();
    for (const r of raw) uuidToSlug.set(r.id, r.slug);

    const out: Category[] = raw.map((r) => {
        const display_name = r.is_combo ? (r.combo_display_name ?? r.name) : r.name;
        const parent_slugs = r.is_combo
            ? r.parent_category_ids.map((uuid) => {
                  const slug = uuidToSlug.get(uuid);
                  if (!slug) {
                      throw new Error(
                          `unresolved parent uuid ${uuid} for combo ${r.slug}`,
                      );
                  }
                  return slug;
              })
            : [];
        return { slug: r.slug, display_name, is_combo: r.is_combo, parent_slugs };
    });

    // Sort: singles first (alphabetical by slug), combos second (alphabetical by slug).
    out.sort((a, b) => {
        if (a.is_combo !== b.is_combo) return a.is_combo ? 1 : -1;
        return a.slug.localeCompare(b.slug);
    });

    return out;
}
