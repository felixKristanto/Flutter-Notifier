
import express from "express";
import "dotenv/config";
import { db, messaging, auth } from "./firebase";
import * as admin from "firebase-admin";

const app = express();

app.use(express.json());

app.post("/send-invitation-notification", async (req, res) => {
  let invitationRef: FirebaseFirestore.DocumentReference | null = null;

  try {
    // 1. Verifikasi Firebase Authentication
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const idToken = authorization.split("Bearer ")[1];
    const decodedToken = await auth.verifyIdToken(idToken);

    // 2. Ambil invitation ID
    const { invitationId } = req.body;

    if (!invitationId) {
      return res.status(400).json({
        success: false,
        message: "invitationId is required",
      });
    }

    // 3. Ambil data invitation dari Firestore
    invitationRef = db.collection("invitations").doc(invitationId);

    const invitationDoc = await invitationRef.get();

    if (!invitationDoc.exists) {
      return res.status(404).json({
        success: false,
        message: "Invitation not found",
      });
    }

    const invitation = invitationDoc.data()!;

    // 4. Pastikan pembuat undangan adalah pengguna terautentikasi
    if (invitation.invitedBy !== decodedToken.uid) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    // 5. Cegah notifikasi ganda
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

    // 6. Cari pengguna berdasarkan email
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

    // 7. Kirim push notification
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
        },
      });
    } catch (error: any) {
      // Hapus token jika sudah tidak valid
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

    // 8. Tandai berhasil
    await invitationRef.update({
      notificationSent: true,
      notificationStatus: "sent",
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

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
