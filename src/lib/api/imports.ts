/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * CSV import endpoints — ported from src/app/api/payroll-register/import,
 * integrations/payroll-upload, integrations/roster-csv. Writes go through the
 * Amplify client; upserts are list-then-write (no native upsert in DynamoDB).
 */
import { client, listAll, configValue } from "./_shared";

/** Run fn over items in parallel chunks — a 300-row payroll CSV written
 *  sequentially is 300+ serial round-trips (tens of seconds, no progress). */
async function inChunks<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

async function findDeveloperByEmail(email: string): Promise<any | null> {
  // Paginated filtered read — `limit: 1` + filter misses rows on DynamoDB
  // (limit caps rows scanned before the filter runs; see _shared.ts).
  return (await listAll(client.models.Developer, { filter: { email: { eq: email } } }))[0] ?? null;
}

// POST /api/payroll-register/import — { label, payDate, rows[] }
export async function payrollRegisterImport(body: any): Promise<any> {
  const { label, payDate, rows } = body;
  const pd = new Date(payDate);
  const year = pd.getFullYear();
  const iso = pd.toISOString();
  const [fringeRaw, meetingRaw] = await Promise.all([configValue("FRINGE_BENEFIT_RATE"), configValue("MEETING_TIME_RATE")]);
  const fringeBenefitRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const meetingTimeRate = meetingRaw ? parseFloat(meetingRaw) : 0;

  // Paginated filtered read — a `limit: 1` lookup here intermittently misses the
  // existing import, creating a duplicate PayrollImport for the same payDate.
  // The cost engine sums ALL imports in the month, so a miss double-counts the
  // entire month's payroll in the journal entries.
  const existingImport = (await listAll(client.models.PayrollImport, { filter: { payDate: { eq: iso } } }))[0];
  const payrollImport = existingImport
    ? (await client.models.PayrollImport.update({ id: existingImport.id, label, fringeBenefitRate, meetingTimeRate })).data
    : (await client.models.PayrollImport.create({ label, payDate: iso, year, fringeBenefitRate, meetingTimeRate })).data;

  const existingEntries = await listAll(client.models.PayrollEntry, { filter: { payrollImportId: { eq: payrollImport!.id } } });
  const entryByDev = new Map(existingEntries.map((e) => [e.developerId, e]));

  // Preload the full developer roster into an email→dev map in one pass. This
  // is both far cheaper than a filtered list() per row and more robust right
  // after a bulk-create (a single full scan sees freshly-committed rows that a
  // per-row GSI-backed filter might briefly miss).
  const devByEmail = new Map<string, any>();
  for (const d of await listAll(client.models.Developer)) {
    devByEmail.set(String(d.email).trim().toLowerCase(), d);
  }

  let imported = 0, skipped = 0, createdDevs = 0;
  const errors: string[] = [];
  // Deduplicate by email up front (last row wins, matching the old sequential
  // update-in-place behavior) so the parallel chunks below can't double-create.
  const rowByEmail = new Map<string, any>();
  for (const row of rows ?? []) {
    const email = (row.email || "").trim().toLowerCase();
    if (!email) { skipped++; continue; }
    rowByEmail.set(email, row);
  }
  await inChunks(Array.from(rowByEmail.entries()), 25, async ([email, row]) => {
    const grossSalary = parseFloat(String(row.grossSalary).replace(/[$,\s]/g, "")) || 0;
    const sbcAmount = parseFloat(String(row.sbcAmount || "0").replace(/[$,\s]/g, "")) || 0;

    // Self-healing: if a developer isn't on the roster, create the profile from
    // the CSV row rather than failing. Developer requires name/email/jiraUserId/
    // role — supply the missing two with sensible defaults. If the create
    // genuinely fails (auth/validation), surface the REAL reason instead of an
    // opaque "Developer not found".
    let developer = devByEmail.get(email);
    if (!developer) {
      const jiraUserId = String(row.jiraUserId || "").trim();
      const res: any = await client.models.Developer.create({
        name: String(row.name || email.split("@")[0]).trim(),
        email,
        // jiraUserId is a GSI key — only set it when non-empty (sparse index);
        // DynamoDB rejects "" for index keys.
        ...(jiraUserId ? { jiraUserId } : {}),
        role: "ENG",
        monthlySalary: 0,
        fringeBenefitRate: fringeBenefitRate,
        stockCompAllocation: 0,
        isActive: true,
      });
      if (res?.errors?.length || !res?.data) {
        const msg = res?.errors?.map((e: any) => e?.message).filter(Boolean).join("; ") || "create returned no data";
        errors.push(`Could not create developer ${email}: ${msg}`);
        skipped++;
        return;
      }
      developer = res.data;
      devByEmail.set(email, developer);
      createdDevs++;
    }

    const existing = entryByDev.get(developer.id);
    if (existing) {
      const res: any = await client.models.PayrollEntry.update({ id: existing.id, grossSalary, sbcAmount });
      if (res?.errors?.length) { errors.push(`Could not update entry for ${email}`); skipped++; return; }
    } else {
      const res: any = await client.models.PayrollEntry.create({ developerId: developer.id, payrollImportId: payrollImport!.id, grossSalary, sbcAmount });
      if (res?.errors?.length || !res?.data) { errors.push(`Could not create entry for ${email}`); skipped++; return; }
      entryByDev.set(developer.id, res.data);
    }
    imported++;
  });
  const message = `Imported ${imported} entries${createdDevs ? `, created ${createdDevs} developers` : ""}, skipped ${skipped}`;
  return { message, imported, skipped, createdDevs, errors, payrollImportId: payrollImport!.id };
}

// POST /api/integrations/payroll-upload — { data[] } (updates existing developers)
export async function payrollUpload(body: any): Promise<any> {
  let updated = 0;
  for (const row of body?.data ?? []) {
    if (!row.email) continue;
    const dev = await findDeveloperByEmail(String(row.email).toLowerCase());
    if (!dev) continue;
    const patch: any = { id: dev.id };
    if (row.monthlySalary) patch.monthlySalary = row.monthlySalary;
    if (row.stockCompAllocation) patch.stockCompAllocation = row.stockCompAllocation;
    if (row.name) patch.name = row.name;
    await client.models.Developer.update(patch);
    updated++;
  }
  return { message: `Updated ${updated} developers`, count: updated };
}

// ── roster-csv (multipart FormData: preview a file, or import parsed rows) ──
const REQUIRED_COLS = ["name", "email", "role"];
const OPTIONAL_COLS = ["monthlySalary", "jiraUserId", "fringeBenefitRate", "stockCompAllocation"];

function parseCSV(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = lines[0].split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  const rows = lines.slice(1).map((line) => {
    const values = line.split(",").map((v) => v.trim().replace(/^"|"$/g, ""));
    return Object.fromEntries(headers.map((h, i) => [h, values[i] || ""]));
  });
  return { headers, rows };
}

export async function rosterCsv(form: FormData): Promise<any> {
  const action = (form.get("action") as string) || "preview";
  const existingEmails = new Set((await listAll(client.models.Developer)).map((d) => String(d.email)));

  if (action === "import") {
    const rawRows = form.get("rows") as string | null;
    const rows: Record<string, string>[] = rawRows ? JSON.parse(rawRows) : [];
    let imported = 0, skipped = 0;
    const errors: string[] = [];
    for (const row of rows) {
      if (!row.email || !row.name) { errors.push(`Missing name/email: ${JSON.stringify(row)}`); continue; }
      const email = row.email.toLowerCase();
      if (existingEmails.has(email)) { skipped++; continue; }
      const jiraUserId = (row.jiraUserId || "").trim();
      try {
        await client.models.Developer.create({
          name: row.name.trim(), email,
          // GSI key — only set when non-empty (sparse index).
          ...(jiraUserId ? { jiraUserId } : {}),
          role: (row.role || "ENG").toUpperCase(),
          monthlySalary: parseFloat(row.monthlySalary) || 0, fringeBenefitRate: parseFloat(row.fringeBenefitRate) || 0.25,
          stockCompAllocation: parseFloat(row.stockCompAllocation) || 0, isActive: true,
        });
        imported++;
      } catch { errors.push(email); }
    }
    return { imported, skipped, errors };
  }

  // preview a freshly-uploaded file
  const file = form.get("file") as File | null;
  if (!file) throw new Error("No file uploaded");
  const { headers, rows } = parseCSV(await file.text());
  const lower = headers.map((h) => h.toLowerCase());
  const missing = REQUIRED_COLS.filter((c) => !lower.includes(c.toLowerCase()));
  if (missing.length > 0) {
    return { __status: 400, error: `Missing required columns: ${missing.join(", ")}`, headers, requiredColumns: REQUIRED_COLS, optionalColumns: OPTIONAL_COLS };
  }
  const colMap: Record<string, string> = {};
  for (const col of [...REQUIRED_COLS, ...OPTIONAL_COLS]) { const found = headers.find((h) => h.toLowerCase() === col.toLowerCase()); if (found) colMap[col] = found; }
  const preview = rows
    .filter((r) => r[colMap.email] && r[colMap.name])
    .map((r) => ({
      name: r[colMap.name], email: r[colMap.email]?.toLowerCase(), role: (r[colMap.role] || "ENG").toUpperCase(),
      monthlySalary: parseFloat(r[colMap.monthlySalary] || "0") || 0, jiraUserId: r[colMap.jiraUserId] || "",
      fringeBenefitRate: parseFloat(r[colMap.fringeBenefitRate] || "0.25") || 0.25, stockCompAllocation: parseFloat(r[colMap.stockCompAllocation] || "0") || 0,
      alreadyExists: existingEmails.has(r[colMap.email]?.toLowerCase()),
    }));
  return { preview, total: preview.length, headers, detectedColumns: Object.keys(colMap) };
}
