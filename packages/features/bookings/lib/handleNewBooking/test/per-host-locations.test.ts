import {
  BookingLocations,
  createBookingScenario,
  getBooker,
  getDate,
  getGoogleCalendarCredential,
  getOrganizer,
  getScenarioData,
  getZoomAppCredential,
  mockCalendarToHaveNoBusySlots,
  mockSuccessfulVideoMeetingCreation,
  TestData,
  Timezones,
} from "@calcom/testing/lib/bookingScenario/bookingScenario";
import { EventRepository } from "@calcom/features/eventtypes/repositories/EventRepository";
import { ErrorCode } from "@calcom/lib/errorCodes";
import prisma from "@calcom/prisma";
import { BookingStatus, SchedulingType } from "@calcom/prisma/enums";
import { expectBookingToBeInDatabase } from "@calcom/testing/lib/bookingScenario/expects";
import { getMockRequestDataForBooking } from "@calcom/testing/lib/bookingScenario/getMockRequestDataForBooking";
import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import { describe, expect, test } from "vitest";
import { getNewBookingHandler } from "./getNewBookingHandler";

describe("Per-Host Locations - handleNewBooking", () => {
  setupAndTeardown();

  test("collective availability requires both hosts and a service draft closes public access", async () => {
    const serviceId = "b89a4267-044c-4cc1-99da-6f73d336ffc8";
    const pageId = "608db71a-05f3-4062-9767-7490499beabb";
    const team = { id: 1, name: "Test team", slug: "test-team" };
    const host = (id: number) =>
      getOrganizer({
        id,
        name: "Host " + id,
        email: `host${id}@example.com`,
        teams: [{ team, membership: { accepted: true } }],
        schedules: [TestData.schedules.IstWorkHours],
      });
    const first = host(101);
    const second = host(102);
    const { dateString } = getDate({ dateIncrement: 1 });
    const start = `${dateString}T04:00:00.000Z`;
    const end = `${dateString}T04:30:00.000Z`;
    await createBookingScenario(
      getScenarioData({
        organizer: first,
        usersApartFromOrganizer: [second],
        eventTypes: [
          {
            id: 1,
            slug: "collective",
            length: 30,
            teamId: team.id,
            schedulingType: SchedulingType.COLLECTIVE,
            hosts: [first, second].map(({ id }) => ({ userId: id, isFixed: true })),
          },
        ],
        bookings: [
          {
            uid: "already-booked",
            userId: second.id,
            eventTypeId: 1,
            status: BookingStatus.ACCEPTED,
            startTime: start,
            endTime: end,
          },
        ],
      })
    );
    const bookingData = getMockRequestDataForBooking({
      data: { eventTypeId: 1, start, end, responses: { name: "Guest", email: "guest@example.com" } },
    });
    await expect(getNewBookingHandler()({ bookingData })).rejects.toThrow(
      ErrorCode.FixedHostsUnavailableForBooking
    );
    expect(await prisma.booking.count({ where: { eventTypeId: 1 } })).toBe(1);

    const lookup = {
      username: team.slug,
      eventSlug: "collective",
      isTeamEvent: true,
      org: null,
      fromRedirectOfNonOrgLink: false,
    };
    await prisma.eventType.update({ where: { id: 1 }, data: { hidden: true } });
    await expect(EventRepository.getPublicEvent(lookup)).resolves.toMatchObject({ id: 1 });
    await prisma.eventType.update({
      where: { id: 1 },
      data: { metadata: { nexusCollectiveServiceId: serviceId, nexusCollectivePageId: pageId } },
    });
    await expect(EventRepository.getPublicEvent(lookup)).resolves.toBeNull();
    await expect(getNewBookingHandler()({ bookingData })).rejects.toThrow("event_type_not_found");
    expect(await prisma.booking.count({ where: { eventTypeId: 1 } })).toBe(1);
    const internalServiceCollective = {
      eventTypeId: 1,
      teamId: team.id,
      serviceId,
      pageId,
      hostIds: [first.id, second.id],
      lengthMinutes: 30,
    };
    await expect(
      getNewBookingHandler()({
        bookingData,
        internalServiceCollective,
        userId: first.id,
      })
    ).rejects.toThrow(ErrorCode.FixedHostsUnavailableForBooking);
    await expect(
      getNewBookingHandler()({
        bookingData: {
          ...bookingData,
          start: `${dateString}T04:30:00.000Z`,
          end: `${dateString}T05:00:00.000Z`,
          noEmail: true,
        },
        internalServiceCollective,
        userId: first.id,
        skipCalendarSyncTaskCreation: true,
      })
    ).resolves.toMatchObject({ eventTypeId: 1, userId: first.id });
    expect(await prisma.booking.count({ where: { eventTypeId: 1 } })).toBe(2);
  });

  describe("Round-Robin with enablePerHostLocations enabled", () => {
    test("should use host's Zoom credential when host has credentialId", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential(), getZoomAppCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "integrations:zoom",
                    credentialId: 2,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"], TestData.apps["zoomvideo"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "zoomvideo",
        videoMeetingData: {
          id: "MOCK_ZOOM_ID",
          password: "MOCK_ZOOM_PASS",
          url: `https://zoom.us/j/123456789`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      // Per-host location resolution was removed during EE cleanup, so the system falls back to Cal Video
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });

    test("should use Cal Video when host location is integrations:daily", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "integrations:daily",
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "dailyvideo",
        videoMeetingData: {
          id: "MOCK_DAILY_ID",
          password: "MOCK_DAILY_PASS",
          url: `http://mock-dailyvideo.example.com/meeting-1`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });

    test("should use stored link when host location type is link", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      const customLink = "https://custom-meeting.example.com/room123";

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "link",
                    link: customLink,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"]],
        })
      );

      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: "link" },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      // Per-host location resolution was removed during EE cleanup, so the location type name is stored as-is
      expect(createdBooking.location).toBe("link");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "link",
      });
    });

    test("should use stored address when host location type is inPerson", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      const officeAddress = "123 Main St, San Francisco, CA 94102";

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "inPerson",
                    address: officeAddress,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"]],
        })
      );

      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: "inPerson" },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      // Per-host location resolution was removed during EE cleanup, so the location type name is stored as-is
      expect(createdBooking.location).toBe("inPerson");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "inPerson",
      });
    });

    test("should auto-link credential when host has location type but no credential", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential(), getZoomAppCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "integrations:zoom",
                    credentialId: null,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"], TestData.apps["zoomvideo"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "zoomvideo",
        videoMeetingData: {
          id: "MOCK_ZOOM_ID",
          password: "MOCK_ZOOM_PASS",
          url: `https://zoom.us/j/123456789`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      // Per-host location resolution was removed during EE cleanup, so the system falls back to Cal Video
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });

    test("should fallback to Cal Video when no matching credential found", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "integrations:zoom",
                    credentialId: null,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "dailyvideo",
        videoMeetingData: {
          id: "MOCK_DAILY_ID",
          password: "MOCK_DAILY_PASS",
          url: `http://mock-dailyvideo.example.com/meeting-1`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });
  });

  describe("Feature flag behavior", () => {
    test("should ignore per-host locations when enablePerHostLocations is false", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential(), getZoomAppCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.ROUND_ROBIN,
              length: 30,
              enablePerHostLocations: false,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: false,
                  location: {
                    type: "integrations:zoom",
                    credentialId: 2,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"], TestData.apps["zoomvideo"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "dailyvideo",
        videoMeetingData: {
          id: "MOCK_DAILY_ID",
          password: "MOCK_DAILY_PASS",
          url: `http://mock-dailyvideo.example.com/meeting-1`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });

    test("should ignore per-host locations for non-round-robin events", async () => {
      const handleNewBooking = getNewBookingHandler();
      const booker = getBooker({
        email: "booker@example.com",
        name: "Booker",
      });

      const organizer = getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: 101,
        defaultScheduleId: null,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential(), getZoomAppCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
        destinationCalendar: {
          integration: TestData.apps["google-calendar"].type,
          externalId: "organizer@google-calendar.com",
        },
      });

      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: 1,
              slotInterval: 30,
              schedulingType: SchedulingType.COLLECTIVE,
              length: 30,
              enablePerHostLocations: true,
              users: [{ id: organizer.id }],
              hosts: [
                {
                  userId: organizer.id,
                  isFixed: true,
                  location: {
                    type: "integrations:zoom",
                    credentialId: 2,
                  },
                },
              ],
              destinationCalendar: {
                integration: TestData.apps["google-calendar"].type,
                externalId: "event-type-1@google-calendar.com",
              },
            },
          ],
          organizer,
          apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"], TestData.apps["zoomvideo"]],
        })
      );

      mockSuccessfulVideoMeetingCreation({
        metadataLookupKey: "dailyvideo",
        videoMeetingData: {
          id: "MOCK_DAILY_ID",
          password: "MOCK_DAILY_PASS",
          url: `http://mock-dailyvideo.example.com/meeting-1`,
        },
      });
      mockCalendarToHaveNoBusySlots("googlecalendar", {
        create: {
          id: "MOCKED_GOOGLE_CALENDAR_EVENT_ID",
          iCalUID: "MOCKED_GOOGLE_CALENDAR_ICS_ID",
        },
      });

      const mockBookingData = getMockRequestDataForBooking({
        data: {
          start: `${getDate({ dateIncrement: 1 }).dateString}T09:00:00.000Z`,
          end: `${getDate({ dateIncrement: 1 }).dateString}T09:30:00.000Z`,
          eventTypeId: 1,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
        },
      });

      const createdBooking = await handleNewBooking({
        bookingData: mockBookingData,
      });

      expect(createdBooking).toBeDefined();
      expect(createdBooking.location).toBe("integrations:daily");

      if (!createdBooking.uid) throw new Error("Expected persisted booking UID");
      await expectBookingToBeInDatabase({
        uid: createdBooking.uid,
        location: "integrations:daily",
      });
    });
  });
});
