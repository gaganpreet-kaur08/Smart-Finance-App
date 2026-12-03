"use server";

import nodemailer from "nodemailer";
import { db } from "../lib/prisma";

// Serialize decimals for safety
const serialize = (obj) => {
  if (!obj) return null;
  const copy = { ...obj };
  if (copy.amount?.toNumber) copy.amount = copy.amount.toNumber();
  else if (copy.amount !== undefined) copy.amount = Number(copy.amount);

  if (copy.balance?.toNumber) copy.balance = copy.balance.toNumber();
  else if (copy.balance !== undefined) copy.balance = Number(copy.balance);

  return copy;
};

// Function to send email safely without breaking application flow
async function sendEmail(to, subject, text, html) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
    console.warn("[BudgetAlert] SMTP not configured. Skipping email delivery:", { to, subject });
    return { success: false, reason: "SMTP not configured in environment" };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const info = await transporter.sendMail({
      from: `"Welth Finance" <${process.env.SMTP_USER}>`,
      to,
      subject,
      text,
      html: html || text.replace(/\n/g, "<br>"),
    });

    console.log("[BudgetAlert] Email sent successfully to:", to, info.messageId);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error("[BudgetAlert] Failed to send email alert:", error.message);
    return { success: false, error: error.message };
  }
}

// Check budgets and send alerts across all users
export async function checkAndSendBudgetAlerts() {
  try {
    // Get all users with budgets
    const users = await db.user.findMany({
      include: {
        budgets: true,
        transactions: true,
      },
    });

    const results = [];

    for (const user of users) {
      if (!user.budgets || !user.budgets.length) continue;

      const budget = user.budgets[0];
      const budgetAmount = serialize(budget).amount;

      if (!budgetAmount || budgetAmount <= 0) continue;

      // Sum total EXPENSE transactions
      const totalSpent = (user.transactions || [])
        .filter((tx) => tx.type === "EXPENSE")
        .reduce((sum, tx) => sum + (serialize(tx).amount || 0), 0);

      const spentPercent = (totalSpent / budgetAmount) * 100;

      // Alert trigger: At least 50% budget utilized
      if (spentPercent >= 50) {
        const isAlertDue =
          !budget.lastAlertSent ||
          new Date(budget.lastAlertSent).toDateString() !== new Date().toDateString();

        if (isAlertDue) {
          let alertTier = "50%";
          let statusSeverity = "CAUTION";
          if (spentPercent >= 100) {
            alertTier = "100%+ (Exceeded)";
            statusSeverity = "CRITICAL";
          } else if (spentPercent >= 80) {
            alertTier = "80%";
            statusSeverity = "HIGH";
          }

          const subject = `[Welth Alert - ${statusSeverity}] ${spentPercent.toFixed(0)}% of your monthly budget used!`;
          const text = `Hi ${user.name || "User"},\n\n` +
            `This is an automated Smart Budget Alert from Welth.\n\n` +
            `You have utilized ${spentPercent.toFixed(1)}% of your monthly budget limit (${alertTier}).\n` +
            `• Budget Allocated: $${budgetAmount.toFixed(2)}\n` +
            `• Total Spent: $${totalSpent.toFixed(2)}\n` +
            `• Remaining Balance: $${Math.max(0, budgetAmount - totalSpent).toFixed(2)}\n\n` +
            `Please review your recent transactions and monitor upcoming expenses.\n\n` +
            `- The Welth Finance Team`;

          const html = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; rounded: 8px;">
              <h2 style="color: ${spentPercent >= 100 ? '#dc2626' : spentPercent >= 80 ? '#ea580c' : '#d97706'};">
                ⚠️ Budget Alert: ${spentPercent.toFixed(0)}% Used (${statusSeverity})
              </h2>
              <p>Hi <strong>${user.name || "User"}</strong>,</p>
              <p>You have consumed <strong>${spentPercent.toFixed(1)}%</strong> of your allocated monthly budget.</p>
              <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
                <tr style="background: #f8fafc;"><td style="padding: 8px; border: 1px solid #e2e8f0;">Budget Limit</td><td style="padding: 8px; border: 1px solid #e2e8f0; font-weight: bold;">$${budgetAmount.toFixed(2)}</td></tr>
                <tr><td style="padding: 8px; border: 1px solid #e2e8f0;">Total Outflows</td><td style="padding: 8px; border: 1px solid #e2e8f0; color: #dc2626; font-weight: bold;">$${totalSpent.toFixed(2)}</td></tr>
                <tr style="background: #f8fafc;"><td style="padding: 8px; border: 1px solid #e2e8f0;">Remaining Balance</td><td style="padding: 8px; border: 1px solid #e2e8f0; color: #16a34a; font-weight: bold;">$${Math.max(0, budgetAmount - totalSpent).toFixed(2)}</td></tr>
              </table>
              <p style="color: #64748b; font-size: 13px;">To adjust your budget or inspect detailed analytics, visit your Welth dashboard.</p>
            </div>
          `;

          if (user.email) {
            await sendEmail(user.email, subject, text, html);
          }

          // Update last alert sent timestamp in DB
          await db.budget.update({
            where: { id: budget.id },
            data: { lastAlertSent: new Date() },
          });

          results.push({ userId: user.id, email: user.email, spentPercent, alerted: true });
        }
      }
    }

    return { success: true, results };
  } catch (error) {
    console.error("[BudgetAlert] Error running checkAndSendBudgetAlerts:", error);
    return { success: false, error: error.message };
  }
}

// Check budget alert for a specific user (called after adding a transaction)
export async function checkUserBudgetAlert(userId) {
  try {
    if (!userId) return { success: false, message: "No userId provided" };

    const user = await db.user.findFirst({
      where: {
        OR: [{ id: userId }, { clerkUserId: userId }],
      },
      include: {
        budgets: true,
        transactions: true,
      },
    });

    if (!user || !user.budgets || !user.budgets.length) {
      return { success: false, message: "User or budget not found" };
    }

    const budget = user.budgets[0];
    const budgetAmount = serialize(budget).amount;
    if (!budgetAmount || budgetAmount <= 0) return { success: false, message: "No positive budget" };

    const totalSpent = (user.transactions || [])
      .filter((tx) => tx.type === "EXPENSE")
      .reduce((sum, tx) => sum + (serialize(tx).amount || 0), 0);

    const spentPercent = (totalSpent / budgetAmount) * 100;
    const alertNeeded = spentPercent >= 50;

    let tier = "SAFE";
    if (spentPercent >= 100) tier = "100%_EXCEEDED";
    else if (spentPercent >= 80) tier = "80%_HIGH";
    else if (spentPercent >= 50) tier = "50%_WARNING";

    // If 50% or more, attempt to send email if not sent today
    if (alertNeeded) {
      const isAlertDue =
        !budget.lastAlertSent ||
        new Date(budget.lastAlertSent).toDateString() !== new Date().toDateString();

      if (isAlertDue && user.email) {
        const subject = `[Welth Alert] ${spentPercent.toFixed(0)}% of your budget has been utilized!`;
        const text = `Hi ${user.name || "User"},\n\nYou have spent ${spentPercent.toFixed(1)}% of your monthly budget ($${totalSpent.toFixed(2)} of $${budgetAmount.toFixed(2)}).\n\nPlease check your dashboard.`;
        await sendEmail(user.email, subject, text);

        await db.budget.update({
          where: { id: budget.id },
          data: { lastAlertSent: new Date() },
        });
      }
    }

    return {
      success: true,
      alertNeeded,
      spentPercent,
      totalSpent,
      budgetAmount,
      remaining: Math.max(0, budgetAmount - totalSpent),
      tier,
    };
  } catch (error) {
    console.error("[BudgetAlert] Error in checkUserBudgetAlert:", error);
    return { success: false, error: error.message };
  }
}
