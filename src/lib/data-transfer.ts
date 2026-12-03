export interface ImportedPatientInput {
  name: string;
  phone: string;
  age: string;
  sex: string;
  alerts: string;
  notes: string;
}

export interface NormalizedBackupDoc {
  collection: "patients" | "appointments" | "lab" | "settings";
  id: string;
  body: Record<string, unknown>;
}

const VALID_COLLECTIONS = new Set(["patients", "appointments", "lab", "settings"]);
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;

/**
 * Escapes a single CSV field following RFC 4180.
 */
export function csvCell(value: unknown): string {
  const str = String(value ?? "");
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/**
 * Parses an RFC-4180 CSV string (with optional UTF-8 BOM) into a 2D array of strings.
 */
export function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i++;
      }
      row.push(cell);
      if (row.some((col) => col.trim() !== "")) {
        rows.push(row);
      }
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  if (row.some((col) => col.trim() !== "")) {
    rows.push(row);
  }

  return rows;
}

/**
 * Normalizes sex values from common spreadsheet variations to OraDesk options.
 */
function normalizeSex(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (!v) return "";
  if (v === "f" || v === "female") return "Female";
  if (v === "m" || v === "male") return "Male";
  if (v === "o" || v === "other") return "Other";
  return raw.trim();
}

/**
 * Maps parsed CSV rows into validated patient input objects.
 * Supports flexible header names (e.g. "Name", "Full name", "Phone", "Mobile", "Alerts", "Notes").
 */
export function mapCsvToPatients(rawText: string): {
  patients: ImportedPatientInput[];
  skipped: number;
} {
  const rows = parseCsvRows(rawText);
  if (rows.length < 2) {
    return { patients: [], skipped: 0 };
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const findCol = (...candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const nameIdx = findCol("full name", "patient name", "name");
  const phoneIdx = findCol("phone", "mobile", "contact", "tel");
  const ageIdx = findCol("age");
  const sexIdx = findCol("sex", "gender");
  const alertsIdx = findCol("medical alert", "alerts", "allerg");
  const notesIdx = findCol("note", "remark", "history");

  // Fall back to column 0 for name if no explicit header matched
  const resolvedNameIdx = nameIdx >= 0 ? nameIdx : 0;

  const patients: ImportedPatientInput[] = [];
  let skipped = 0;

  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    const name = (cols[resolvedNameIdx] || "").trim();
    if (!name) {
      skipped++;
      continue;
    }
    patients.push({
      name,
      phone: phoneIdx >= 0 ? (cols[phoneIdx] || "").trim() : "",
      age: ageIdx >= 0 ? (cols[ageIdx] || "").trim() : "",
      sex: sexIdx >= 0 ? normalizeSex(cols[sexIdx] || "") : "",
      alerts: alertsIdx >= 0 ? (cols[alertsIdx] || "").trim() : "",
      notes: notesIdx >= 0 ? (cols[notesIdx] || "").trim() : "",
    });
  }

  return { patients, skipped };
}

/**
 * Checks whether a document ID is safe and valid for OraDesk storage.
 */
export function isValidDocId(id: string): boolean {
  return SAFE_DOC_ID_RE.test(id) && id !== "." && id !== "..";
}

/**
 * Normalizes either an Admin Backup JSON ({ documents: [...] })
 * or a Clinic App Backup JSON ({ app: 'OraDesk', kind: 'backup', data: { ... } }).
 */
export function extractBackupDocuments(payload: unknown): {
  valid: boolean;
  documents: NormalizedBackupDoc[];
  skipped: number;
  counts: Record<"patients" | "appointments" | "lab" | "settings", number>;
} {
  const counts = { patients: 0, appointments: 0, lab: 0, settings: 0 };
  const documents: NormalizedBackupDoc[] = [];
  let skipped = 0;

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, documents, skipped, counts };
  }

  const obj = payload as Record<string, unknown>;

  const pushDoc = (collection: unknown, id: unknown, body: unknown) => {
    if (
      typeof collection !== "string" ||
      !VALID_COLLECTIONS.has(collection) ||
      typeof id !== "string" ||
      !isValidDocId(id) ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      skipped++;
      return;
    }
    const coll = collection as NormalizedBackupDoc["collection"];
    documents.push({
      collection: coll,
      id,
      body: body as Record<string, unknown>,
    });
    counts[coll]++;
  };

  // Format 1: Admin Backup JSON ({ documents: [...] })
  if (Array.isArray(obj.documents)) {
    for (const entry of obj.documents) {
      if (!entry || typeof entry !== "object") {
        skipped++;
        continue;
      }
      const item = entry as Record<string, unknown>;
      pushDoc(item.collection, item.id, item.body);
    }
    return { valid: true, documents, skipped, counts };
  }

  // Format 2: Clinic App Backup JSON ({ app: 'OraDesk', kind: 'backup', data: { ... } })
  if (obj.app === "OraDesk" && obj.kind === "backup" && obj.data && typeof obj.data === "object") {
    const dataObj = obj.data as Record<string, unknown>;
    for (const coll of ["patients", "appointments", "lab", "settings"] as const) {
      const bucket = dataObj[coll];
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
      for (const [id, docBody] of Object.entries(bucket as Record<string, unknown>)) {
        pushDoc(coll, id, docBody);
      }
    }
    return { valid: true, documents, skipped, counts };
  }

  return { valid: false, documents, skipped, counts };
}

/**
 * Generates a compact unique ID matching the OraDesk clinic frontend format.
 */
export function generateDocId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
