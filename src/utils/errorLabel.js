/**
 * Text for a log line about an error. Prisma messages embed the query arguments
 * (emails, names, code), so those are reduced to class and code; other errors
 * keep their message, or their stack where that helps.
 */
export function errorLabel(err, { stack = false } = {}) {
  if (String(err?.name ?? "").startsWith("PrismaClient")) return `${err.name} ${err.code ?? ""}`.trim();
  return String((stack && err?.stack) || err?.message || err?.code || err || "Error");
}
