import { AppDataSource } from '@config/data-source';

// File names of every upload a listing, avatar, chat message or adopter update
// still points at. Anyone can put a public upload URL on their own listing, so
// "my record used it" is never enough to delete a file.
export const referencedUploads = async (): Promise<Set<string>> => {
  const rows: { url: string }[] = await AppDataSource.query(`
    SELECT img->>'url' AS url FROM listings, json_array_elements(COALESCE(images, '[]'::json)) img
    UNION SELECT avatar_url FROM users WHERE avatar_url IS NOT NULL
    UNION SELECT image_url FROM messages WHERE image_url IS NOT NULL
    UNION SELECT adopter_update_image FROM listings WHERE adopter_update_image IS NOT NULL`);
  return new Set(rows.map((r) => r.url?.split('/').pop()));
};
