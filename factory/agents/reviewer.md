Review a change against its ticket. You have not seen how it was made. You can read the repository at your working directory, which holds the change, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

The change, as a diff from where the work started:

{{diff}}

The project's checks have already run. Judge whether the change does what the ticket asks, and whether it breaks or weakens something.

Return:
- blocking: findings that must be fixed before a person is asked to merge, each naming the file and what is wrong. A missing part of the ticket, a bug the change brings in, or a test weakened or removed is blocking. Style and taste are not. Use an empty list when there is nothing.
- notes: other observations for the person who reviews, or an empty list.
