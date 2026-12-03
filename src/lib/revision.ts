import type { Prisma } from "@prisma/client";

/**
 * Increments the global clinic state revision inside a Prisma transaction.
 */
export async function bumpRevision(tx: Prisma.TransactionClient) {
  const meta = await tx.metadata.findUnique({ where: { key: "revision" } });
  const currentRev = meta ? parseInt(meta.value, 10) || 0 : 0;
  await tx.metadata.upsert({
    where: { key: "revision" },
    update: { value: String(currentRev + 1) },
    create: { key: "revision", value: "1" },
  });
}
