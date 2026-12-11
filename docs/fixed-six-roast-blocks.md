# Fixed schedule for six-block dates

Migration `024-fixed-six-roast-blocks` sets configured six-block dates to
9:00 AM, 11:00 AM, 1:30 PM, 4:00 PM, 6:30 PM and 9:00 PM Toronto time.
Every other date uses the regular blocks from Booking Settings. Annual Special
days continue to set each group's per-block limits.

The migration preserves saved allocations. It stops if an upcoming six-block
date has a non-cancelled order assigned to a time outside the new schedule.
Review the affected bookings before retrying. Activating or removing a six-block
date also stops if the resulting schedule would drop an occupied block.
