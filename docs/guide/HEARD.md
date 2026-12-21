# Heard

The Heard tab lists what was heard in the current decode.

- Systems heard: per system, protocol, type, vendor, control and voice frequencies, first and last heard.
- Talkgroups: calls, aliases, and encryption details (ALG and KEY information).
- Radio IDs: calls and the talkgroups each radio ID is associated with.

Actions: select a system, add a talkgroup to a group list, **Export to Excel**, and clear the heard data.

**Export to Excel** downloads one `dsdweb-heard.xlsx` workbook from the current Heard data without clearing or changing it. The first two sheets are **System Details** and **Observed Talkgroup Details**; each observed system and talkgroup pair then has a sheet listing its radio IDs, aliases and call counts (radio call counts are system totals). Identically numbered talkgroups on different systems stay separate.

Adding a talkgroup to a list uses the group lists described in [Trunking and lists](TRUNKING_AND_LISTS.md).
