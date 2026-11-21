import express from "express";
import "dotenv/config";
import { db, messaging, auth } from "./firebase";
import * as admin from "firebase-admin";

const app = express();

app.use(express.json());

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

    // if (!claimed) {
    //   return res.status(200).json({
    //     success: true,
    //     message: "Notification already processed or processing",
    //   });
    // }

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
    // 1. Validasi autentikasi
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const idToken = authorization.split("Bearer ")[1];
    const decodedToken = await auth.verifyIdToken(idToken);

    // 2. Ambil request
    const { transactionId, walletId } = req.body;

    if (!transactionId || !walletId) {
      return res.status(400).json({
        success: false,
        message: "transactionId and walletId are required",
      });
    }

    // 3. Ambil transaksi
    const transactionDoc = await db
      .collection("TRANSAKSI")
      .doc(transactionId)
      .get();

    if (!transactionDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found",
      });
    }

    const transaction = transactionDoc.data()!;

    // 4. Validasi pembuat transaksi
    // if (transaction.createdBy !== decodedToken.uid) {
    //   return res.status(403).json({
    //     success: false,
    //     message: "Forbidden",
    //   });
    // }

    // Pastikan transaksi benar-benar milik wallet tersebut
    if (String(transaction.WALLET_ID) !== String(walletId)) {
      return res.status(400).json({
        success: false,
        message: "Wallet ID does not match transaction",
      });
    }

    // 5. Ambil wallet
    const walletDoc = await db.collection("wallets").doc(walletId).get();

    if (!walletDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Wallet not found",
      });
    }

    const wallet = walletDoc.data()!;

    // 6. Ambil memberIds
    const memberIds: string[] = wallet.memberIds ?? [];

    // 7. Hilangkan pembuat transaksi
    // const recipientIds = [
    //   ...new Set(memberIds.filter((uid) => uid !== decodedToken.uid)),
    // ];
    const recipientIds = [...new Set(memberIds.filter((uid) => uid !== null))];

    if (recipientIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: "No other wallet members",
      });
    }

    // 8. Ambil user berdasarkan UID
    const userRefs = recipientIds.map((uid) => db.collection("users").doc(uid));

    const userDocs = await db.getAll(...userRefs);

    const tokens = userDocs
      .filter((doc) => doc.exists)
      .map((doc) => ({
        uid: doc.id,
        token: doc.data()?.fcmToken,
      }))
      .filter((user) => Boolean(user.token));

    if (tokens.length === 0) {
      return res.status(200).json({
        success: true,
        message: "No valid FCM tokens found",
      });
    }

    // 9. Kirim notifikasi ke semua anggota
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

    // 10. Hapus token yang sudah tidak valid
    const invalidTokenCodes = [
      "messaging/registration-token-not-registered",
      "messaging/invalid-registration-token",
    ];

    const cleanup = response.responses.map(async (result, index) => {
      if (
        !result.success &&
        invalidTokenCodes.includes(result.error?.code ?? "")
      ) {
        await db.collection("users").doc(tokens[index].uid).update({
          fcmToken: admin.firestore.FieldValue.delete(),
        });
      }
    });

    await Promise.all(cleanup);

    return res.status(200).json({
      success: true,
      message: "History notifications processed",
      successCount: response.successCount,
      failureCount: response.failureCount,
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

function getWibDateInfo(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(date);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value); // 1 - 12
  const day = Number(parts.find((p) => p.type === "day")?.value); // 1 - 31

  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthKey = `${year}-${String(month).padStart(2, "0")}`;

  return { year, month, day, lastDayOfMonth, monthKey };
}

app.post("/process-reminders", async (req, res) => {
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
      .collection("reminders")
      .where("active", "==", true)
      .get();

    const invalidTokenCodes = [
      "messaging/registration-token-not-registered",
      "messaging/invalid-registration-token",
    ];

    const processedIds: string[] = [];

    for (const doc of snapshot.docs) {
      const reminder = doc.data();
      const rawDay = Number(reminder.dayOfMonth);

      if (!rawDay || rawDay < 1 || rawDay > 31) {
        continue;
      }

      const effectiveDay = Math.min(rawDay, lastDayOfMonth);
      const isDueToday = effectiveDay === todayDay;
      const alreadyTriggeredThisMonth =
        reminder.lastTriggeredMonth === monthKey;

      if (!isDueToday || alreadyTriggeredThisMonth) {
        continue;
      }

      const tokens: { uid: string; token: string }[] = [];

      if (reminder.walletId) {
        const walletDoc = await db
          .collection("wallets")
          .doc(String(reminder.walletId))
          .get();

        if (walletDoc.exists) {
          const memberIds: string[] = walletDoc.data()?.memberIds ?? [];
          const recipientIds = [
            ...new Set(memberIds.filter((uid) => Boolean(uid))),
          ];

          if (recipientIds.length > 0) {
            const userRefs = recipientIds.map((uid) =>
              db.collection("users").doc(uid),
            );
            const userDocs = await db.getAll(...userRefs);

            for (const userDoc of userDocs) {
              const fcmToken = userDoc.data()?.fcmToken;
              if (userDoc.exists && fcmToken) {
                tokens.push({
                  uid: userDoc.id,
                  token: String(fcmToken),
                });
              }
            }
          }
        }
      }

      if (tokens.length > 0) {
        const formattedAmount = Number(reminder.amount || 0).toLocaleString(
          "id-ID",
        );
        const noteText = reminder.note ? ` (${reminder.note})` : "";

        const response = await messaging.sendEach(
          tokens.map((item) => ({
            token: item.token,
            notification: {
              title: `Pengingat: ${reminder.name ?? "Tagihan"}`,
              body: `Rp ${formattedAmount} • ${reminder.categoryName ?? "Pengingat"}${noteText}`,
            },
            data: {
              type: "reminder",
              reminderId: doc.id,
              walletId: String(reminder.walletId ?? ""),
              categoryId: String(reminder.categoryId ?? ""),
              amount: String(reminder.amount ?? 0),
              screen: "reminder-detail",
            },
          })),
        );

        await Promise.all(
          response.responses.map(async (result, idx) => {
            if (
              !result.success &&
              invalidTokenCodes.includes(result.error?.code ?? "")
            ) {
              await db.collection("users").doc(tokens[idx].uid).update({
                fcmToken: admin.firestore.FieldValue.delete(),
              });
            }
          }),
        );
      }

      await doc.ref.update({
        lastTriggeredMonth: monthKey,
        lastTriggeredAt: new Date(),
      });

      processedIds.push(doc.id);
    }

    return res.status(200).json({
      success: true,
      monthKey,
      todayDay,
      lastDayOfMonth,
      processedCount: processedIds.length,
      processedIds,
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

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
