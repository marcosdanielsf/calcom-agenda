export const getDefinedBufferTimes = () => {
  return [5, 10, 15, 20, 30, 45, 60, 90, 120];
};

// An existing event can have a full day of cleanup or preparation. The proposed
// event's own buffer is cumulative, even across midnight and DST transitions.
export const MAX_SERVICE_BUFFER_MINUTES = 1440;
export function bufferedBookingRange(start: Date, end: Date, before = 0, after = 0) {
  return {
    startDate: new Date(start.getTime() - (MAX_SERVICE_BUFFER_MINUTES + before) * 60000),
    endDate: new Date(end.getTime() + (MAX_SERVICE_BUFFER_MINUTES + after) * 60000),
  };
}
