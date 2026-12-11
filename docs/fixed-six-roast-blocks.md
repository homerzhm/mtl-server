# Fixed schedule for six-block dates

Migration `025-preserve-booked-roast-blocks` sets configured six-block dates to
9:00 AM, 11:00 AM, 1:30 PM, 4:00 PM, 6:30 PM and 9:00 PM Toronto time.
Every other date uses the regular blocks from Booking Settings. Annual Special
days continue to set each group's per-block limits.

If an upcoming six-block date has a non-cancelled allocation outside those
times, the date keeps its previous schedule. Staff can continue using those
blocks with the normal capacity limits. The migration takes a private snapshot
under the booking lock and leaves order and allocation rows untouched. Later
cancellations or changes to regular blocks do not change a preserved schedule.
Activating or removing a six-block date still stops if the resulting schedule
would drop an occupied block.

The release runner applies migration 025 in place of 024 wherever 024 is still
pending. Where 024 already ran, migration 025 applies as a normal follow-up.
