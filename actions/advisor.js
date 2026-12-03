"use server";

import { auth } from "@clerk/nextjs/server";
import { checkUser } from "../lib/checkUser";
import { db } from "../lib/prisma";
import { answerFinancialQuestion, buildSnapshot } from "../lib/finance/advisor";

function serialize(row) {
  return {
    ...row,
    amount: row.amount?.toNumber ? row.amount.toNumber() : Number(row.amount),
    balance: row.balance?.toNumber ? row.balance.toNumber() : row.balance != null ? Number(row.balance) : undefined,
  };
}

export async function askAdvisor(question) {
  const text = String(question || "").trim();
  if (!text) throw new Error("Enter a question.");
  if (text.length > 500) throw new Error("Keep the question under 500 characters.");

  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");
  const user = (await db.user.findUnique({ where: { clerkUserId: userId } })) || (await checkUser());
  if (!user) throw new Error("User not found");

  const [accounts, transactions, budget] = await Promise.all([
    db.account.findMany({ where: { userId: user.id } }),
    db.transaction.findMany({ where: { userId: user.id }, orderBy: { date: "desc" } }),
    db.budget.findFirst({ where: { userId: user.id } }),
  ]);

  const snapshot = buildSnapshot({
    accounts: accounts.map(serialize),
    transactions: transactions.map(serialize),
    budget: budget ? { ...budget, amount: budget.amount?.toNumber ? budget.amount.toNumber() : Number(budget.amount) } : null,
  });

  const result = answerFinancialQuestion(text, snapshot);
  return { success: true, ...result };
}
