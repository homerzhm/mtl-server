# Six-block roast dates

Staff accounts with both Staff and Admin claims can use the booking configuration callable to list today’s and upcoming Toronto dates or change one date with the current booking revision. Membership adds the 9:00 AM and 9:00 PM blocks to the standard schedule for every group. Annual Special days still determine each group’s per-block limit. Automatic pickup starts at 8:00 AM every day. Explicit allocations for new orders still require pickup at or after the allocated block.

The schema maintenance prepares the empty date table, registers the compatible SQL Connect schema through the guarded booking procedure, and removes temporary connector access. Apply the roast schedule SQL migration before deploying the callable changes. The Orders runtime receives only SELECT, INSERT and DELETE on the date table. The native booking lock serializes schedule changes with allocation writes. A date cannot be removed while a non-cancelled order uses an extra block. Past dates remain for historical availability.

Update Staff devices before using the configuration in production. Older builds assume a single block list for each month and can fail to load a month containing a six-block date. Verify the mixed schedule in development first.
