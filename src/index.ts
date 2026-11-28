import express, { type Request, type Response } from "express";
import "dotenv/config";
import { db, messaging, auth } from "./firebase";
import * as admin from "firebase-admin";

const app = express();

app.use(express.json());

const FieldValue = admin.firestore.FieldValue;

app.post("/send-invitation-notification", async (req, res) => {
  let invitationRef: FirebaseFirestore.DocumentReference | null = null;

  try {
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const idToken = authorization.split("Bearer ")[1];
    const decodedToken = await auth.verifyIdToken(idToken);

    const { invitationId } = req.body;

    if (!invitationId) {
      return res.status(400).json({
        success: false,
        message: "invitationId is required",
      });
    }

    invitationRef = db.collection("invitations").doc(invitationId);

    const invitationDoc = await invitationRef.get();

    if (!invitationDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Invitation not found",
      });
    }

    const invitation = invitationDoc.data()!;

    if (invitation.invitedBy !== decodedToken.uid) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    const claimed = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(invitationRef!);

      if (!current.exists) return false;

      if (
        current.data()?.notificationSent === true ||
        current.data()?.notificationStatus === "processing"
      ) {
        return false;
      }

      transaction.update(invitationRef!, {
        notificationStatus: "processing",
      });

      return true;
    });

    if (!claimed) {
      return res.status(200).json({
        success: true,
        message: "Notification already processed or processing",
      });
    }

    const users = await db
      .collection("users")
      .where("email", "==", invitation.inviteeEmail)
      .limit(1)
      .get();

    if (users.empty) {
      await invitationRef.update({
        notificationStatus: "no_user",
      });

      return res.status(404).json({
        success: false,
        message: "Invitee not found",
      });
    }

    const user = users.docs[0];
    const token = user.data().fcmToken;

    if (!token) {
      await invitationRef.update({
        notificationStatus: "no_token",
      });

      return res.status(200).json({
        success: true,
        message: "User has no FCM token",
      });
    }

    try {
      await messaging.send({
        token,
        notification: {
          title: "Undangan Kolaborasi",
          body: `Kamu diundang bergabung ke dompet ${invitation.walletName}`,
        },
        data: {
          type: "invitation",
          walletId: String(invitation.walletId),
          screen: "invitation-detail",
          invitationId: invitationRef.id,
        },
      });
    } catch (error: any) {
      if (
        error.code === "messaging/registration-token-not-registered" ||
        error.code === "messaging/invalid-registration-token"
      ) {
        await user.ref.update({
          fcmToken: admin.firestore.FieldValue.delete(),
        });

        await invitationRef.update({
          notificationStatus: "no_token",
        });

        return res.status(200).json({
          success: false,
          message: "FCM token invalid. User must refresh token.",
          code: error.code,
        });
      }

      throw error;
    }

    await invitationRef.update({
      notificationSent: true,
      notificationStatus: "a",
      notificationSentAt: new Date(),
    });

    return res.status(200).json({
      success: true,
      message: "Notification sent successfully",
    });
  } catch (error: any) {
    console.error("Notification error:", error);

    if (invitationRef) {
      try {
        await invitationRef.update({
          notificationStatus: "failed",
        });
      } catch (updateError) {
        console.error("Failed to update invitation status:", updateError);
      }
    }

    return res.status(500).json({
      success: false,
      message: "Failed to send notification",
      error: error.message,
      code: error.code ?? null,
    });
  }
});

app.post("/send-history-notification", async (req, res) => {
  try {
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const idToken = authorization.split("Bearer ")[1];
    const decodedToken = await auth.verifyIdToken(idToken);

    const { transactionId, walletId } = req.body;

    if (!transactionId || !walletId) {
      return res.status(400).json({
        success: false,
        message: "transactionId and walletId are required",
      });
    }

    let transactionDoc = await db
      .collection("TRANSAKSI")
      .doc(transactionId)
      .get();

    let isTransfer = false;

    if (!transactionDoc.exists) {
      transactionDoc = await db.collection("TRANSFER").doc(transactionId).get();

      isTransfer = true;
    }

    if (!transactionDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found",
      });
    }

    const transaction = transactionDoc.data()!;

    if (isTransfer) {
      const walletSumber = String(transaction.WALLET_ID_SUMBER);
      const walletTujuan = String(transaction.WALLET_ID_TUJUAN);

      if (
        walletSumber !== String(walletId) &&
        walletTujuan !== String(walletId)
      ) {
        return res.status(400).json({
          success: false,
          message: "Wallet ID does not match transfer",
        });
      }
    } else {
      if (String(transaction.WALLET_ID) !== String(walletId)) {
        return res.status(400).json({
          success: false,
          message: "Wallet ID does not match transaction",
        });
      }
    }

    const walletDoc = await db.collection("wallets").doc(walletId).get();

    if (!walletDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Wallet not found",
      });
    }

    const wallet = walletDoc.data()!;

    const members: Record<string, string> = wallet.members ?? {};

    const creatorRole = members[decodedToken.uid];

    if (creatorRole !== "editor") {
      return res.status(200).json({
        success: true,
        message: "Creator is not an editor, notification skipped",
      });
    }

    const recipientIds = Object.entries(members)
      .filter(([, role]) => role === "owner")
      .map(([uid]) => uid);

    if (recipientIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: "No owner found",
      });
    }

    const saved = await Promise.allSettled(
      recipientIds.map((uid) =>
        addNotifTransaction({
          uid,
          type: "history",
          iDDetail: String(transactionId),
        }),
      ),
    );

    saved.forEach((r, i) => {
      if (r.status === "rejected") {
        console.error("Gagal simpan notif:", recipientIds[i], r.reason);
      }
    });

    const savedCount = saved.filter((r) => r.status === "fulfilled").length;

    let successCount = 0;
    let failureCount = 0;
    let pushMessage = "Push notification processed";

    try {
      const userDocs = await db.getAll(
        ...recipientIds.map((uid) => db.collection("users").doc(uid)),
      );

      const tokens = userDocs
        .filter((doc) => doc.exists)
        .map((doc) => ({
          uid: doc.id,
          token: doc.data()?.fcmToken,
        }))
        .filter((user) => Boolean(user.token));

      if (tokens.length === 0) {
        pushMessage = "No valid FCM tokens found";
      } else {
        const response = await messaging.sendEach(
          tokens.map((user) => ({
            token: user.token!,
            notification: {
              title: "Transaksi Baru",
              body: `Ada transaksi baru di dompet ${wallet.name}`,
            },
            data: {
              type: "history",
              walletId: String(walletId),
              transactionId: String(transactionId),
              screen: "history-transaksi",
            },
          })),
        );

        successCount = response.successCount;
        failureCount = response.failureCount;

        const invalidTokenCodes = [
          "messaging/registration-token-not-registered",
          "messaging/invalid-registration-token",
        ];

        await Promise.all(
          response.responses.map(async (result, index) => {
            if (
              !result.success &&
              invalidTokenCodes.includes(result.error?.code ?? "")
            ) {
              await db.collection("users").doc(tokens[index].uid).update({
                fcmToken: admin.firestore.FieldValue.delete(),
              });
            }
          }),
        );
      }
    } catch (pushError: any) {
      console.error("Push gagal, notif in-app tetap tersimpan:", pushError);
      pushMessage = "Push failed";
    }

    return res.status(200).json({
      success: true,
      savedCount,
      pushMessage,
      successCount,
      failureCount,
    });
  } catch (error: any) {
    console.error("History notification error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to send history notification",
      error: error.message,
      code: error.code ?? null,
    });
  }
});

const REMINDER_CONCURRENCY = 5;

const FCM_BATCH_SIZE = 500;

const CLAIM_TIMEOUT_MS = 15 * 60 * 1000;

const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

type TokenRecipient = {
  uid: string;
  token: string;
};

type ProcessResult = {
  id: string;
  status: "sent" | "partial" | "no_recipients" | "skipped" | "failed";
  successCount?: number;
  failureCount?: number;
  error?: string;
};

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  callback: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;

      if (index >= items.length) return;

      results[index] = await callback(items[index]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );

  return results;
}

async function getDocumentsInChunks<T>(
  items: T[],
  getRef: (item: T) => FirebaseFirestore.DocumentReference,
) {
  const results: FirebaseFirestore.DocumentSnapshot[] = [];

  for (let i = 0; i < items.length; i += 500) {
    const chunk = items.slice(i, i + 500);
    const refs = chunk.map(getRef);

    const docs = await db.getAll(...refs);
    results.push(...docs);
  }

  return results;
}

async function deleteInvalidTokens(uids: string[]) {
  const uniqueUids = [...new Set(uids)];

  for (let i = 0; i < uniqueUids.length; i += 500) {
    const batch = db.batch();

    const chunk = uniqueUids.slice(i, i + 500);

    for (const uid of chunk) {
      batch.update(db.collection("users").doc(uid), {
        fcmToken: FieldValue.delete(),
      });
    }

    await batch.commit();
  }
}

async function claimReminder(
  ref: FirebaseFirestore.DocumentReference,
  monthKey: string,
): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) return false;

    const data = snapshot.data()!;

    if (data.active !== true) return false;

    if (data.lastTriggeredMonth === monthKey) {
      return false;
    }

    const processingAt = data.processingAt;
    const now = Date.now();

    if (
      processingAt &&
      typeof processingAt.toMillis === "function" &&
      now - processingAt.toMillis() < CLAIM_TIMEOUT_MS
    ) {
      return false;
    }

    transaction.update(ref, {
      processingMonth: monthKey,
      processingAt: admin.firestore.Timestamp.now(),
    });

    return true;
  });
}

async function completeReminder(
  ref: FirebaseFirestore.DocumentReference,
  monthKey: string,
  status: string,
  successCount = 0,
  failureCount = 0,
) {
  await ref.update({
    lastTriggeredMonth: monthKey,
    lastTriggeredAt: FieldValue.serverTimestamp(),

    processingMonth: FieldValue.delete(),
    processingAt: FieldValue.delete(),

    lastProcessingStatus: status,
    lastSuccessCount: successCount,
    lastFailureCount: failureCount,
  });
}

async function releaseReminder(ref: FirebaseFirestore.DocumentReference) {
  await ref.update({
    processingMonth: FieldValue.delete(),
    processingAt: FieldValue.delete(),
  });
}

async function sendReminderNotifications(
  tokens: TokenRecipient[],
  reminder: FirebaseFirestore.DocumentData,
  archiveId: string,
) {
  let successCount = 0;
  let failureCount = 0;

  const invalidUids: string[] = [];

  const formattedAmount = Number(reminder.amount || 0).toLocaleString("id-ID");

  const noteText = reminder.note ? ` (${reminder.note})` : "";

  for (let i = 0; i < tokens.length; i += FCM_BATCH_SIZE) {
    const chunk = tokens.slice(i, i + FCM_BATCH_SIZE);

    const response = await messaging.sendEach(
      chunk.map((item) => ({
        token: item.token,

        notification: {
          title: `Pengingat: ${reminder.name ?? "Tagihan"}`,
          body: `Rp ${formattedAmount} • ${
            reminder.categoryName ?? "Pengingat"
          }${noteText}`,
        },

        data: {
          type: "reminder",
          archiveId,
          walletId: String(reminder.walletId ?? ""),
          categoryId: String(reminder.categoryId ?? ""),
          amount: String(reminder.amount ?? 0),
          screen: "reminder-detail",
        },
      })),
    );

    successCount += response.successCount;
    failureCount += response.failureCount;

    response.responses.forEach((result, index) => {
      if (
        !result.success &&
        INVALID_TOKEN_CODES.has(result.error?.code ?? "")
      ) {
        invalidUids.push(chunk[index].uid);
      }
    });
  }

  if (invalidUids.length > 0) {
    await deleteInvalidTokens(invalidUids);
  }

  return {
    successCount,
    failureCount,
  };
}

function getWibDateInfo() {
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const getPart = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";

  const year = Number(getPart("year"));
  const month = Number(getPart("month"));
  const day = Number(getPart("day"));

  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const monthKey = `${year}-${String(month).padStart(2, "0")}`;

  return {
    day,
    lastDayOfMonth,
    monthKey,
  };
}

async function createReminderArchive(
  reminderId: string,
  monthKey: string,
  reminder: FirebaseFirestore.DocumentData,
  wallet: FirebaseFirestore.DocumentData,
) {
  const archiveId = `${reminderId}_${monthKey}`;

  const archiveRef = db
    .collection("reminder_notification_archive")
    .doc(archiveId);

  const newArchiveData = {
    reminderId,
    monthKey,
    name: reminder.name ?? "Tagihan",
    amount: Number(reminder.amount ?? 0),
    note: reminder.note ?? "",
    dayOfMonth: reminder.dayOfMonth ?? null,
    walletId: String(reminder.walletId ?? ""),
    walletName: wallet.name ?? "",
    categoryId: String(reminder.categoryId ?? ""),
    categoryName: reminder.categoryName ?? "",
    sentAt: FieldValue.serverTimestamp(),
    status: false,
  };

  const archiveData = await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(archiveRef);

    if (existing.exists) {
      return existing.data()!;
    }

    transaction.create(archiveRef, newArchiveData);

    return newArchiveData;
  });

  return { archiveId, archiveData };
}

app.post("/process-reminders", async (req: Request, res: Response) => {
  try {
    const cronSecret = req.headers["x-cron-secret"];

    if (!process.env.CRON_SECRET || cronSecret !== process.env.CRON_SECRET) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const { day: todayDay, lastDayOfMonth, monthKey } = getWibDateInfo();

    const snapshot = await db
      .collectionGroup("reminders")
      .where("active", "==", true)
      .get();

    const reminders = snapshot.docs;

    const results: ProcessResult[] = [];

    const walletCache = new Map<
      string,
      Promise<FirebaseFirestore.DocumentSnapshot>
    >();

    const userCache = new Map<
      string,
      Promise<FirebaseFirestore.DocumentSnapshot>
    >();

    const getWallet = (walletId: string) => {
      if (!walletCache.has(walletId)) {
        walletCache.set(walletId, db.collection("wallets").doc(walletId).get());
      }

      return walletCache.get(walletId)!;
    };

    const getUser = (uid: string) => {
      if (!userCache.has(uid)) {
        userCache.set(uid, db.collection("users").doc(uid).get());
      }

      return userCache.get(uid)!;
    };

    const processed = await mapLimit(
      reminders,
      REMINDER_CONCURRENCY,
      async (doc): Promise<ProcessResult> => {
        const reminder = doc.data();
        const rawDay = Number(reminder.dayOfMonth);

        if (!Number.isInteger(rawDay) || rawDay < 1 || rawDay > 31) {
          return {
            id: doc.id,
            status: "skipped",
          };
        }

        const effectiveDay = Math.min(rawDay, lastDayOfMonth);

        if (effectiveDay !== todayDay) {
          return {
            id: doc.id,
            status: "skipped",
          };
        }

        const claimed = await claimReminder(doc.ref, monthKey);

        if (!claimed) {
          return {
            id: doc.id,
            status: "skipped",
          };
        }

        try {
          if (!reminder.walletId) {
            await completeReminder(doc.ref, monthKey, "no_recipients");

            return {
              id: doc.id,
              status: "no_recipients",
            };
          }

          const walletDoc = await getWallet(String(reminder.walletId));

          if (!walletDoc.exists) {
            await completeReminder(doc.ref, monthKey, "no_recipients");

            return {
              id: doc.id,
              status: "no_recipients",
            };
          }

          const wallet = walletDoc.data()!;

          const memberIds: string[] = walletDoc.data()?.memberIds ?? [];

          const recipientIds = [
            ...new Set(
              memberIds.filter((uid) => typeof uid === "string" && uid.trim()),
            ),
          ];

          if (recipientIds.length === 0) {
            await completeReminder(doc.ref, monthKey, "no_recipients");

            return {
              id: doc.id,
              status: "no_recipients",
            };
          }

          const userDocs = await Promise.all(
            recipientIds.map((uid) => getUser(uid)),
          );

          const tokens: TokenRecipient[] = [];

          userDocs.forEach((userDoc, index) => {
            const fcmToken = userDoc.data()?.fcmToken;

            if (userDoc.exists && fcmToken) {
              tokens.push({
                uid: recipientIds[index],
                token: String(fcmToken),
              });
            }
          });

          if (tokens.length === 0) {
            await completeReminder(doc.ref, monthKey, "no_recipients");

            return {
              id: doc.id,
              status: "no_recipients",
            };
          }

          const { archiveId, archiveData } = await createReminderArchive(
            doc.id,
            monthKey,
            reminder,
            wallet,
          );

          await Promise.all(
            tokens.map((recipient) =>
              addNotif(recipient.uid, "reminder", doc.id, monthKey, archiveId),
            ),
          );

          const delivery = await sendReminderNotifications(
            tokens,
            archiveData,
            archiveId,
          );

          if (delivery.successCount === 0) {
            await releaseReminder(doc.ref);

            return {
              id: doc.id,
              status: "failed",
              successCount: 0,
              failureCount: delivery.failureCount,
            };
          }

          const status = delivery.failureCount > 0 ? "partial" : "sent";

          await completeReminder(
            doc.ref,
            monthKey,
            status,
            delivery.successCount,
            delivery.failureCount,
          );

          return {
            id: doc.id,
            status,
            successCount: delivery.successCount,
            failureCount: delivery.failureCount,
          };
        } catch (error: any) {
          try {
            await releaseReminder(doc.ref);
          } catch (releaseError) {
            console.error("Failed to release reminder:", doc.id, releaseError);
          }

          console.error("Reminder processing error:", doc.id, error);

          return {
            id: doc.id,
            status: "failed",
            error: error.message ?? "Unknown error",
          };
        }
      },
    );

    results.push(...processed);

    const count = (status: ProcessResult["status"]) =>
      results.filter((item) => item.status === status).length;

    const totalSuccess = results.reduce(
      (sum, item) => sum + (item.successCount ?? 0),
      0,
    );

    const totalFailure = results.reduce(
      (sum, item) => sum + (item.failureCount ?? 0),
      0,
    );

    return res.status(200).json({
      success: true,

      monthKey,
      todayDay,
      lastDayOfMonth,

      summary: {
        totalReminders: reminders.length,
        sent: count("sent"),
        partial: count("partial"),
        noRecipients: count("no_recipients"),
        skipped: count("skipped"),
        failed: count("failed"),

        notificationSuccess: totalSuccess,
        notificationFailure: totalFailure,
      },

      results,
    });
  } catch (error: any) {
    console.error("Process reminders error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to process reminders",
      error: error.message,
      code: error.code ?? null,
    });
  }
});

app.post("/ping-delay", async (req: Request, res: Response) => {
  try {
    const cronSecret = req.headers["x-cron-secret"];
    if (process.env.CRON_SECRET && cronSecret !== process.env.CRON_SECRET) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));

    return res.status(200).json({
      success: true,
      message: "Waited 2 seconds, no action performed",
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error.message ?? "Ping failed",
    });
  }
});

app.post("/cleanup-read-notifications", async (req: Request, res: Response) => {
  try {
    const cronSecret = req.headers["x-cron-secret"];

    if (!process.env.CRON_SECRET || cronSecret !== process.env.CRON_SECRET) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const now = new Date();
    const sixDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);

    const cutoffTimestamp = admin.firestore.Timestamp.fromDate(sixDaysAgo);

    let deletedNotificationCount = 0;
    let deletedInvitationCount = 0;
    let deletedReminderArchiveCount = 0;
    let batchCount = 0;

    const processedNotifications: {
      notificationId: string;
      type: string;
      iDDetail: string | null;
      archiveId: string | null;
      relatedDocumentDeleted: string | null;
    }[] = [];

    while (true) {
      const snapshot = await db
        .collectionGroup("notification")
        .where("isRead", "==", "readed")
        .where("readAt", "<", cutoffTimestamp)
        .limit(200)
        .get();

      if (snapshot.empty) break;

      const batch = db.batch();

      for (const doc of snapshot.docs) {
        const data = doc.data();

        const type = String(data.type ?? "");
        const iDDetail = data.iDDetail ? String(data.iDDetail) : null;
        const archiveId = data.archiveId ? String(data.archiveId) : null;

        let relatedDocumentDeleted: string | null = null;

        // =====================================
        // INVITATION
        // =====================================
        if (type === "invitation" && iDDetail) {
          const invitationRef = db.collection("invitations").doc(iDDetail);

          batch.delete(invitationRef);

          deletedInvitationCount++;

          relatedDocumentDeleted = `invitations/${iDDetail}`;
        } else if (type === "reminder" && archiveId) {
          const allReminderNotifications = await db
            .collectionGroup("notification")
            .where("archiveId", "==", archiveId)
            .get();

          const allUsersHaveRead = allReminderNotifications.docs.every(
            (notificationDoc) => {
              const notificationData = notificationDoc.data();

              return (
                notificationData.isRead === "readed" &&
                notificationData.readAt != null &&
                notificationData.readAt.toMillis() < cutoffTimestamp.toMillis()
              );
            },
          );

          if (allUsersHaveRead) {
            const archiveRef = db
              .collection("reminder_notification_archive")
              .doc(archiveId);

            batch.delete(archiveRef);

            deletedReminderArchiveCount++;

            relatedDocumentDeleted = `reminder_notification_archive/${archiveId}`;
          }

          batch.delete(doc.ref);

          processedNotifications.push({
            notificationId: doc.id,
            type,
            iDDetail,
            archiveId,
            relatedDocumentDeleted,
          });

          continue;
        }

        batch.delete(doc.ref);

        processedNotifications.push({
          notificationId: doc.id,
          type,
          iDDetail,
          archiveId,
          relatedDocumentDeleted,
        });
      }

      await batch.commit();

      deletedNotificationCount += snapshot.size;
      batchCount++;
    }

    return res.status(200).json({
      success: true,
      message:
        "Old notifications and related documents cleaned up successfully",

      summary: {
        deletedNotificationCount,
        deletedInvitationCount,
        deletedReminderArchiveCount,
        batchCount,
        cutoffDate: sixDaysAgo.toISOString(),
        executedAt: now.toISOString(),
      },
      processedNotifications,
    });
  } catch (error: any) {
    console.error("Cleanup notifications error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to cleanup notifications",
      error: error.message,
      code: error.code ?? null,
    });
  }
});

const addNotif = async (
  uid: string,
  type: string,
  iDDetail: string,
  monthKey: string,
  archiveId: string,
): Promise<void> => {
  const notifRef = db.collection("users").doc(uid).collection("notification");

  const existingNotif = await notifRef
    .where("type", "==", type)
    .where("archiveId", "==", archiveId)
    .limit(1)
    .get();

  if (!existingNotif.empty) {
    await existingNotif.docs[0].ref.update({
      isRead: "unread",
      createdAt: FieldValue.serverTimestamp(),
    });
  } else {
    await notifRef.add({
      type,
      iDDetail,
      archiveId,
      monthKey,
      isRead: "unread",
      createdAt: FieldValue.serverTimestamp(),
    });
  }
};

const addNotifTransaction = async ({
  uid,
  type,
  iDDetail,
}: {
  uid: string;
  type: string;
  iDDetail: string;
}): Promise<void> => {
  const notifRef = db.collection("users").doc(uid).collection("notification");

  const existingNotif = await notifRef
    .where("type", "==", type)
    .where("iDDetail", "==", iDDetail)
    .limit(1)
    .get();

  if (!existingNotif.empty) {
    await existingNotif.docs[0].ref.update({
      isRead: "unread",
      createdAt: FieldValue.serverTimestamp(),
    });
  } else {
    await notifRef.add({
      type,
      iDDetail,
      isRead: "unread",
      createdAt: FieldValue.serverTimestamp(),
    });
  }
};

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
