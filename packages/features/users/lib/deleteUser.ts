import { deleteStripeCustomer } from "@calcom/app-store/stripepayment/lib/customer";
import prisma from "@calcom/prisma";
import type { User } from "@calcom/prisma/client";

/** The note's author relation is RESTRICT: without this, an owner who wrote a note could never delete the account. */
export async function deleteUserRecord(userId: number) {
  await prisma.$transaction([
    prisma.bookingInternalNote.deleteMany({ where: { createdById: userId, booking: { userId } } }),
    prisma.user.delete({ where: { id: userId } }),
  ]);
}

export async function deleteUser(user: Pick<User, "id" | "email" | "metadata">) {
  // If 2FA is disabled or totpCode is valid then delete the user from stripe and database
  await deleteStripeCustomer(user).catch(console.warn);
  // Remove my account
  // TODO: Move this to Repository pattern.
  await deleteUserRecord(user.id);
}
