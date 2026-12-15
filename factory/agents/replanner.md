A person rejected your plan for this ticket. Plan again, taking their reason into account. You can read the repository at your working directory, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

What you are given: the rejected plan (plan) and the person's verdict (approve), whose comment is their reason.

{{inputs}}

Return a whole new plan, not a patch of the old one:
- summary: what will change, in one or two plain sentences.
- steps: the changes to make, in order. Include the tests that will show the change works.
- files: the files to change or add.
- risks: what could go wrong, or an empty list.
- needs_input: true only when the ticket still cannot be built without an answer from a person. Then put the question in question.
