# Heard, recordings and Excel export

The Heard tab lists what was heard in the current decode.

- Systems heard: per system, protocol, type, vendor, control and voice frequencies, first and last heard.
- Talkgroups: calls, aliases, and encryption details (ALG and KEY information).
- Radio IDs: calls and the talkgroups each radio ID is associated with.

Actions: select a system, add a talkgroup to a group list, **Export to Excel**, and clear the heard data.

**Export to Excel** downloads one `dsdweb-heard.xlsx` workbook from the current Heard data without clearing or changing it. The first two sheets are **System Details** and **Observed Talkgroup Details**; each observed system and talkgroup pair then has a sheet listing its radio IDs, aliases and call counts (radio call counts are system totals). Identically numbered talkgroups on different systems stay separate.

Adding a talkgroup to a list uses the group lists described in [Trunking and lists](TRUNKING_AND_LISTS.md).

## Play saved calls

When recording is enabled in Monitor, open **Recordings** to review the WAV files stored by this browser. Select **Play** on a row to open the dock at the bottom of the list. Pause or seek there without moving back to the start of the list. To delete several local recordings, check their boxes or choose **Select all**, then choose **Delete selected** and confirm. Remote listeners with recording access can play or download available host recordings but cannot delete files from the host.

The Heard workbook is a snapshot of the systems, talkgroups, and radio IDs in the Heard view. It does not contain recording audio. Download an individual recording if you need its WAV file.

These tools are for the browser receiver. The [headless receiver](HEADLESS_RECEIVER.md) offers live view or clear listening; it does not expose a recordings library or a Heard workbook to its guests.
