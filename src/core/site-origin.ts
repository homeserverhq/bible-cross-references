/**
 * The origin a build writes when the real one is supplied at runtime.
 *
 * A static build normally bakes the origin into canonical URLs, Open Graph tags and the sitemap.
 * The self-hosted image cannot: it is built once and may be reached through any host name. It
 * writes this reserved origin instead, and `server/static.ts` replaces it on the way out. The
 * `.invalid` TLD is reserved by RFC 2606, so nothing can ever be fetched from it by accident.
 */
export const SITE_ORIGIN_PLACEHOLDER = 'http://site-origin.invalid';
