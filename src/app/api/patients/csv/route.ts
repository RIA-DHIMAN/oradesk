import { NextResponse } from "next/server";
import prisma from "../../../../lib/prisma";
import { getCurrentSession } from "../../../../lib/auth";
import { logAuditEvent } from "../../../../lib/audit";
import {
  csvCell,
  generateDocId,
  ImportedPatientInput,
  mapCsvToPatients,
} from "../../../../lib/data-transfer";
import { bumpRevision } from "../../../../lib/revision";

export const dynamic = "force-dynamic";

function isPlanItemDone(item: { done?: number; stages?: unknown[] }) {
  const stageCount = Array.isArray(item.stages) ? item.stages.length : 0;
  return (item.done || 0) >= Math.max(1, stageCount);
}

/**
 * GET /api/patients/csv
 * Exports clinic patients as an Excel-compatible UTF-8 CSV (or ?template=1 for a sample CSV).
 */
export async function GET(req: Request) {
  const session = await getCurrentSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  if (searchParams.get("template") === "1") {
    const sampleRows = [
      ["Name", "Phone", "Age", "Sex", "Medical alerts", "Notes"],
      ["Rohan Mehta", "9810012345", "34", "Male", "Penicillin allergy", "Routine checkup"],
      ["Ananya Singh", "9810067890", "29", "Female", "", "Aesthetics consultation"],
    ];
    const csv = "\uFEFF" + sampleRows.map((r) => r.map(csvCell).join(",")).join("\r\n");
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="OraDesk-patients-template.csv"',
      },
    });
  }

  try {
    const [patientDocs, appointmentDocs] = await Promise.all([
      prisma.document.findMany({ where: { collection: "patients" } }),
      prisma.document.findMany({ where: { collection: "appointments" } }),
    ]);

    const apptsByPatient = new Map<string, string[]>();
    for (const doc of appointmentDocs) {
      try {
        const appt = JSON.parse(doc.body);
        if (appt && appt.patientId && appt.date && appt.status !== "noshow") {
          const list = apptsByPatient.get(appt.patientId) || [];
          list.push(String(appt.date));
          apptsByPatient.set(appt.patientId, list);
        }
      } catch {
        // Ignore invalid appointment JSON
      }
    }

    const parsedPatients: Array<{ id: string; data: Record<string, any> }> = [];
    for (const doc of patientDocs) {
      try {
        parsedPatients.push({ id: doc.id, data: JSON.parse(doc.body) });
      } catch {
        // Ignore invalid patient JSON
      }
    }

    parsedPatients.sort((a, b) =>
      String(a.data.name || "").localeCompare(String(b.data.name || ""))
    );

    const todayStr = new Date().toISOString().split("T")[0];
    const rows: unknown[][] = [
      [
        "Name",
        "Phone",
        "Age",
        "Sex",
        "Medical alerts",
        "Notes",
        "Pending treatment",
        "Last visit",
        "Next visit",
      ],
    ];

    for (const { id, data: p } of parsedPatients) {
      const dates = (apptsByPatient.get(id) || []).slice().sort();
      const lastVisit = dates.filter((d) => d <= todayStr).pop() || "";
      const nextVisit = dates.find((d) => d > todayStr) || "";
      const pendingPlan = Array.isArray(p.plan)
        ? p.plan
            .filter((item: any) => !isPlanItemDone(item))
            .map((item: any) => `${item.proc || ""}${item.tooth ? ` ${item.tooth}` : ""}`.trim())
            .filter(Boolean)
            .join("; ")
        : "";

      rows.push([
        p.name || "",
        p.phone || "",
        p.age || "",
        p.sex || "",
        p.alerts || "",
        p.notes || "",
        pendingPlan,
        lastVisit,
        nextVisit,
      ]);
    }

    const csv = "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");

    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="OraDesk-patients-${todayStr}.csv"`,
      },
    });
  } catch (err: any) {
    console.error("Patient CSV export error:", err);
    return NextResponse.json({ error: "Failed to export patients CSV." }, { status: 500 });
  }
}

/**
 * POST /api/patients/csv
 * Imports patient records from CSV text or structured patient array.
 */
export async function POST(req: Request) {
  const session = await getCurrentSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    const body = await req.json();
    let patients: ImportedPatientInput[] = [];
    let skipped = 0;

    if (typeof body?.csvText === "string") {
      const parsed = mapCsvToPatients(body.csvText);
      patients = parsed.patients;
      skipped = parsed.skipped;
    } else if (Array.isArray(body?.patients)) {
      for (const item of body.patients) {
        const name = String(item?.name || "").trim();
        if (!name) {
          skipped++;
          continue;
        }
        patients.push({
          name,
          phone: String(item?.phone || "").trim(),
          age: String(item?.age || "").trim(),
          sex: String(item?.sex || "").trim(),
          alerts: String(item?.alerts || "").trim(),
          notes: String(item?.notes || "").trim(),
        });
      }
    } else {
      return NextResponse.json({ error: "Please provide a valid CSV file." }, { status: 400 });
    }

    if (patients.length === 0) {
      return NextResponse.json(
        { error: "No valid patient rows found. Make sure there is a 'Name' column with data." },
        { status: 400 }
      );
    }

    if (patients.length > 2000) {
      return NextResponse.json(
        { error: "Please import up to 2,000 patients at a time." },
        { status: 400 }
      );
    }

    const now = new Date().toISOString();

    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < patients.length; i++) {
        const p = patients[i];
        const id = `${generateDocId()}_${i}`;
        const docBody = JSON.stringify({
          name: p.name,
          phone: p.phone,
          age: p.age,
          sex: p.sex,
          alerts: p.alerts,
          notes: p.notes,
          chart: {},
          plan: [],
          history: [],
          createdAt: now,
        });

        await tx.document.create({
          data: {
            collection: "patients",
            id,
            body: docBody,
          },
        });
      }
      await bumpRevision(tx);
    });

    await logAuditEvent({
      userId: session.user.id,
      action: "IMPORT_PATIENTS",
      details: `${session.user.name} (${session.user.loginId}) imported ${patients.length} patient records via CSV${skipped ? ` (${skipped} empty rows skipped)` : ""}.`,
    });

    return NextResponse.json({
      ok: true,
      imported: patients.length,
      skipped,
    });
  } catch (err: any) {
    console.error("Patient CSV import error:", err);
    return NextResponse.json({ error: "Failed to import patients." }, { status: 500 });
  }
}
