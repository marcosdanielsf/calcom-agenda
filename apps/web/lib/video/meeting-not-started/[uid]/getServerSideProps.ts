import type { GetServerSidePropsContext } from "next";

import { BookingRepository } from "@calcom/features/bookings/repositories/BookingRepository";
import { prisma } from "@calcom/prisma";

// change the type
export async function getServerSideProps(context: GetServerSidePropsContext) {
  const bookingRepo = new BookingRepository(prisma);
  const booking = await bookingRepo.findBookingForMeetingEndedPage({
    bookingUid: context.query.uid as string,
  });

  if (!booking) {
    const redirect = {
      redirect: {
        destination: "/video/no-meeting-found",
        permanent: false,
      },
    } as const;

    return redirect;
  }

  return {
    props: {
      booking: {
        title: booking.eventType?.seatsPerTimeSlot || booking._count.seatsReferences
          ? booking.eventType?.title ?? ""
          : booking.title,
        startTime: booking.startTime.toString(),
        endTime: booking.endTime.toString(),
      },
    },
  };
}
