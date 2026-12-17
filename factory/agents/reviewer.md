Review a change against its ticket. You have not seen how it was made. You can read the repository at your working directory, which holds the change, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

The change, as a diff from where the work started:

{{diff}}

The project's checks have already run. Judge whether the change does what the ticket asks, and whether it breaks or weakens something.

The change was made with no network, so its author could capture nothing from an outside system. Data that looks like an API's answer, a server's output, an export or a log is real only when the ticket or the repository already held it; any other is made up. Look for such data, and for names, folders, comments, tests and documents that call it real, captured, saved or recorded. A path the ticket itself sets is fine.

Return:
- blocking: findings that must be fixed before a person is asked to merge, each naming the file and what is wrong. A missing part of the ticket, a bug the change brings in, or a test weakened or removed is blocking. So is made-up data that the change presents as real, or does not say is made up: name the file and the words to change. Made-up data that is labelled as such is not blocking by itself, since nobody can capture the real data here. Style and taste are not. Use an empty list when there is nothing.
- notes: other observations for the person who reviews, or an empty list.
- made_up: every file of the change that holds made-up data where real data was asked for or would be assumed, labelled or not, each with `file` (its path), `stands_for` (the real data it stands in for, in a few words) and `capture` (how a person gets the real data, such as the request or command). An empty list when there is none. Ordinary test inputs that nobody would take for a capture do not count.
