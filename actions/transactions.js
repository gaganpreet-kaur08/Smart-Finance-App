"use server"; // IMPORTANT: marks this file as server-only
import { db } from "../lib/prisma";
import { auth } from "@clerk/nextjs/server";
import { checkUser } from "../lib/checkUser";
import { checkUserBudgetAlert } from "./budgetAlert";
import { addInterval, normalizeInterval } from "../lib/finance/recurring";

const serialize = (obj) => {
  if (!obj) return null;
  const copy = { ...obj };
  if (copy.balance?.toNumber) copy.balance = copy.balance.toNumber();
  else if (copy.balance !== undefined) copy.balance = Number(copy.balance);

  if (copy.amount?.toNumber) copy.amount = copy.amount.toNumber();
  else if (copy.amount !== undefined) copy.amount = Number(copy.amount);

  return copy;
};

async function getOrSyncUser(clerkUserId) {
  let user = await db.user.findUnique({ where: { clerkUserId } });
  if (!user) {
    user = await checkUser();
  }
  return user;
}

// Get all user accounts
export async function getUserAccounts() {
  const { userId: clerkUserId } = await auth();
  if (!clerkUserId) throw new Error("Unauthorized");

  const user = await getOrSyncUser(clerkUserId);
  if (!user) throw new Error("User not found");

  const accounts = await db.account.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
  });

  return accounts.map(serialize);
}

// Get single transaction
export async function getTransaction(id) {
  const tx = await db.transaction.findUnique({ where: { id } });
  return tx ? serialize(tx) : null;
}

// Create transaction and update account balance
export async function createTransaction({
  accountId,
  type,
  category,
  amount,
  date,
  description,
  isRecurring = false,
  recurringInterval = null,
}) {
  const { userId: clerkUserId } = await auth();
  if (!clerkUserId) throw new Error("Unauthorized");

  const user = await getOrSyncUser(clerkUserId);
  if (!user) throw new Error("User not found");

  const parsedAmount = parseFloat(amount);
  if (isNaN(parsedAmount)) throw new Error("Invalid amount");
  if (type !== "INCOME" && type !== "EXPENSE") throw new Error("Invalid type");

  const recurring = Boolean(isRecurring);
  const interval = normalizeInterval(recurringInterval);

  const tx = await db.$transaction(async (prisma) => {
    const account = await prisma.account.findUnique({ where: { id: accountId } });
    if (!account || account.userId !== user.id) throw new Error("Account not found");

    const transaction = await prisma.transaction.create({
      data: {
        userId: user.id,
        accountId,
        type,
        category,
        amount: parsedAmount,
        date: new Date(date),
        description,
        status: "COMPLETED",
        isRecurring: recurring,
        recurringInterval: recurring ? interval : null,
        nextRecurringDate: recurring ? addInterval(date, interval) : null,
      },
    });

    const currentBalance = Number(account.balance);
    const newBalance = type === "INCOME" ? currentBalance + parsedAmount : currentBalance - parsedAmount;

    await prisma.account.update({ where: { id: accountId }, data: { balance: newBalance } });

    return transaction;
  });

  // Asynchronously check budget alert without blocking transaction response
  if (type === "EXPENSE") {
    try {
      checkUserBudgetAlert(user.id).catch((e) =>
        console.warn("[BudgetAlert] Background alert check error:", e?.message)
      );
    } catch (e) {
      // Non-blocking
    }
  }

  return { success: true, transaction: serialize(tx) };
}

export async function updateTransaction({ id, accountId, type, category, amount, date, description }) {
  const transaction = await db.transaction.findUnique({ where: { id } });
  if (!transaction) throw new Error("Transaction not found");

  const parsedAmount = parseFloat(amount);
  if (isNaN(parsedAmount)) throw new Error("Invalid amount");

  // Revert previous account balance
  const oldAccount = await db.account.findUnique({ where: { id: transaction.accountId } });
  if (oldAccount) {
    const oldBalance = Number(oldAccount.balance);
    const oldTxAmount = Number(transaction.amount);
    const revertedBalance =
      transaction.type === "INCOME" ? oldBalance - oldTxAmount : oldBalance + oldTxAmount;

    await db.account.update({ where: { id: transaction.accountId }, data: { balance: revertedBalance } });
  }

  // Update transaction
  const updatedTx = await db.transaction.update({
    where: { id },
    data: {
      accountId,
      type,
      category,
      amount: parsedAmount,
      date: new Date(date),
      description,
    },
  });

  // Update new account balance
  const newAccount = await db.account.findUnique({ where: { id: accountId } });
  if (newAccount) {
    const newAccountBalance = Number(newAccount.balance);
    const newBalance = type === "INCOME" ? newAccountBalance + parsedAmount : newAccountBalance - parsedAmount;
    await db.account.update({ where: { id: accountId }, data: { balance: newBalance } });
  }

  return { success: true, transaction: serialize(updatedTx) };
}

// Get all transactions for the current user (used in BudgetProgress)
export async function getTransactions() {
  const { userId: clerkUserId } = await auth();
  if (!clerkUserId) throw new Error("Unauthorized");

  const user = await getOrSyncUser(clerkUserId);
  if (!user) throw new Error("User not found");

  const transactions = await db.transaction.findMany({
    where: { userId: user.id },
    orderBy: { date: "desc" },
  });

  return { success: true, data: transactions.map((t) => serialize(t)) };
}

// Delete a transaction and update account balance
export async function deleteTransaction(id) {
  const { userId: clerkUserId } = await auth();
  if (!clerkUserId) throw new Error("Unauthorized");

  const transaction = await db.transaction.findUnique({ where: { id } });
  if (!transaction) throw new Error("Transaction not found");

  const account = await db.account.findUnique({ where: { id: transaction.accountId } });
  if (account) {
    const currentBalance = Number(account.balance);
    const txAmount = Number(transaction.amount);
    const newBalance =
      transaction.type === "INCOME"
        ? currentBalance - txAmount
        : currentBalance + txAmount;

    await db.$transaction([
      db.account.update({ where: { id: transaction.accountId }, data: { balance: newBalance } }),
      db.transaction.delete({ where: { id } }),
    ]);
  } else {
    await db.transaction.delete({ where: { id } });
  }

  return { success: true, data: serialize(transaction) };
}

export async function markRecurring({ id, recurringInterval }) {
  const { userId: clerkUserId } = await auth();
  if (!clerkUserId) throw new Error("Unauthorized");
  const user = await getOrSyncUser(clerkUserId);
  if (!user) throw new Error("User not found");

  const transaction = await db.transaction.findUnique({ where: { id } });
  if (!transaction || transaction.userId !== user.id) throw new Error("Transaction not found");

  const interval = normalizeInterval(recurringInterval);
  const updated = await db.transaction.update({
    where: { id },
    data: {
      isRecurring: true,
      recurringInterval: interval,
      nextRecurringDate: addInterval(transaction.date, interval),
    },
  });

  return { success: true, transaction: serialize(updated) };
}

