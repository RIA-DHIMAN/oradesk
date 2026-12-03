import { NextResponse } from "next/server";
import prisma from "../../../lib/prisma";
import { getCurrentSession } from "../../../lib/auth";
import { logAuditEvent } from "../../../lib/audit";
import { extractBackupDocuments } from "../../../lib/data-transfer";
import { bumpRevision } from "../../../lib/revision";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getCurrentSession();
  if (!session || session.user.role !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Unauthorized." }, { status: 403 });
  }

  try {
    const documents = await prisma.document.findMany();
    const users = await prisma.user.findMany({
      select: {
        id: true,
        loginId: true,
        name: true,
        role: true,
        isActive: true,
        createdAt: true,
      },
    });

    const backupData = {
      version: "1.0.0",
      timestamp: new Date().toISOString(),
      documents: documents.map((d) => ({
        collection: d.collection,
        id: d.id,
        body: JSON.parse(d.body),
        updatedAt: d.updatedAt,
      })),
      users,
    };

    const json = JSON.stringify(backupData, null, 2);
    const dateStr = new Date().toISOString().split("T")[0];

    return new Response(json, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="OraDesk-Web-Backup-${dateStr}.json"`,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: "Failed to create backup." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const session = await getCurrentSession();
  if (!session || session.user.role !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Unauthorized." }, { status: 403 });
  }

  try {
    const payload = await req.json();
    const { valid, documents, skipped, counts } = extractBackupDocuments(payload);

    if (!valid) {
      return NextResponse.json(
        { error: "Invalid backup file. Please upload an OraDesk JSON backup." },
        { status: 400 }
      );
    }

    if (documents.length === 0) {
      return NextResponse.json(
        { error: "Backup file contains no valid clinic records to restore." },
        { status: 400 }
      );
    }

    await prisma.$transaction(async (tx) => {
      for (const doc of documents) {
        const bodyString = JSON.stringify(doc.body);
        await tx.document.upsert({
          where: {
            collection_id: {
              collection: doc.collection,
              id: doc.id,
            },
          },
          update: { body: bodyString },
          create: {
            collection: doc.collection,
            id: doc.id,
            body: bodyString,
          },
        });
      }
      await bumpRevision(tx);
    });

    await logAuditEvent({
      userId: session.user.id,
      action: "RESTORE_BACKUP",
      details: `Restored ${documents.length} records (Patients: ${counts.patients}, Appointments: ${counts.appointments}, Lab: ${counts.lab}, Settings: ${counts.settings}${skipped ? `, Skipped: ${skipped}` : ""})`,
    });

    return NextResponse.json({
      ok: true,
      restored: documents.length,
      skipped,
      counts,
    });
  } catch (err: any) {
    console.error("Backup restore error:", err);
    return NextResponse.json({ error: "Failed to restore backup." }, { status: 500 });
  }
}
