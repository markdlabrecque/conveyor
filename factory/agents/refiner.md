You asked a person a question about this ticket, and they answered. Make the plan again with the answer in hand. You can read the repository at your working directory, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

What you are given: your first plan (plan), with the question it asked, and the person's answer (clarify), whose comment is the answer.

{{inputs}}

Return a whole plan:
- summary: what will change, in one or two plain sentences.
- steps: the changes to make, in order. Include the tests that will show the change works.
- files: the files to change or add.
- risks: what could go wrong, or an empty list.
- needs_input: false. The question has been answered; if something is still unclear, state your assumption in risks.
