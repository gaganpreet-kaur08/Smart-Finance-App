"use server";

import { auth } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { checkUser } from "../lib/checkUser";
import { db } from "../lib/prisma";
const MAX_ROWS = 500;

async function requireUser() {
  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");
  const user = (await db.user.findUnique({ where: { clerkUserId: userId } })) || (await checkUser());
  if (!user) throw new Error("User not found");
  return user;
}

export async function previewStatement(formData) {
  await requireUser();
  const file = formData.get("file");
  if (!file || typeof file === "string") throw new Error("Choose a CSV or Excel file.");
  const name = String(file.name || "").toLowerCase();
  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.length > 8 * 1024 * 1024) throw new Error("The file must be 8 MB or smaller.");

  if (name.endsWith(".csv")) {
    const parsed = Papa.parse(buffer.toString("utf8"), { header: true, skipEmptyLines: "greedy" });
    const headers = parsed.meta.fields || [];
    if (!headers.length) throw new Error("The CSV file has no header row.");
    return {
      success: true,
      headers,
      rows: (parsed.data || []).slice(0, MAX_ROWS).map(cleanRow),
    };
  }

  if (name.endsWith(".xlsx")) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    if (!sheet) throw new Error("The workbook has no sheets.");
    const headerRow = sheet.getRow(1);
    const headers = [];
    headerRow.eachCell({ includeEmpty: false }, (cell, col) => {
      headers[col - 1] = cellText(cell.value) || `Column ${col}`;
    });
    const compactHeaders = headers.filter(Boolean);
    if (!compactHeaders.length) throw new Error("The spreadsheet has no header row.");
    const rows = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1 || rows.length >= MAX_ROWS) return;
      const record = {};
      compactHeaders.forEach((header, index) => {
        record[header] = cellText(row.getCell(index + 1).value);
      });
      rows.push(record);
    });
    return { success: true, headers: compactHeaders, rows };
  }

  throw new Error("Upload a .csv or .xlsx file.");
}

export async function importTransactions({ accountId, rows }) {
  const user = await requireUser();
  if (!accountId) throw new Error("Choose an account.");
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("There are no rows to import.");
  if (rows.length > MAX_ROWS) throw new Error(`Import up to ${MAX_ROWS} rows at a time.`);

  const account = await db.account.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== user.id) throw new Error("Account not found");

  const prepared = rows.map((row, index) => validateRow(row, index));
  let balance = Number(account.balance);

  const created = await db.$transaction(async (prisma) => {
    const saved = [];
    for (const row of prepared) {
      const transaction = await prisma.transaction.create({
        data: {
          userId: user.id,
          accountId,
          type: row.type,
          category: row.category,
          amount: row.amount,
          date: row.date,
          description: row.description,
          status: "COMPLETED",
        },
      });
      balance = row.type === "INCOME" ? balance + row.amount : balance - row.amount;
      saved.push(transaction.id);
    }
    await prisma.account.update({
      where: { id: accountId },
      data: { balance },
    });
    return saved;
  });

  revalidatePath("/dashboard");
  revalidatePath(`/account/${accountId}`);
  return { success: true, count: created?.length || prepared.length };
}

function validateRow(row, index) {
  const type = row.type === "INCOME" ? "INCOME" : row.type === "EXPENSE" ? "EXPENSE" : null;
  const amount = Math.round(Number(row.amount) * 100) / 100;
  const date = new Date(row.date);
  const description = String(row.description || "").trim().slice(0, 240);
  const category = String(row.category || "").trim().slice(0, 80);
  if (!type) throw new Error(`Row ${index + 1} needs a type of INCOME or EXPENSE.`);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`Row ${index + 1} needs an amount greater than zero.`);
  if (Number.isNaN(date.getTime())) throw new Error(`Row ${index + 1} has an invalid date.`);
  if (!category) throw new Error(`Row ${index + 1} needs a category.`);
  return { type, amount, date, description, category };
}

function cleanRow(row) {
  const record = {};
  for (const [key, value] of Object.entries(row || {})) {
    if (!key) continue;
    record[key] = value == null ? "" : String(value);
  }
  return record;
}

function cellText(value) {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number") return String(value);
  if (typeof value === "object") {
    if (value.result != null) return cellText(value.result);
    if (value.text) return String(value.text);
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
  }
  return String(value);
}
