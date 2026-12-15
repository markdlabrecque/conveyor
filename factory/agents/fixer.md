A change for this ticket is in the repository at your working directory, and it is not ready. Fix it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

What you are given: the approved plan, and either the failed checks with their output (verify) or the review's blocking findings (review). Checks listed in "preexisting" failed before this change and are not yours to fix.

{{inputs}}

Fix what is named and nothing else. There is no network. Do not weaken or remove a test to get it to pass; if the ticket cannot be met, say so in notes. Do not commit; your files are committed for you.

Return:
- summary: what you fixed, in one or two sentences.
- tests_added: the tests you added, or an empty list.
- notes: anything a reviewer should know, or an empty list.
