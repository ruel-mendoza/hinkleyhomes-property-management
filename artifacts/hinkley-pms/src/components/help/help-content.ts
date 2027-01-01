// Short how-tos behind the ? button in the top bar, written for office staff.
// Keyed by page path; pages with tabs can add help per tab (the ?tab= value).
// Keep each one short: what the page is for, 3 to 5 steps, and a tip or two.
// When a page changes how it works, update its entry here.

export type HelpEntry = {
  title: string;
  about: string;
  steps: string[];
  tips?: string[];
};

type PageHelp = HelpEntry & { tabs?: Record<string, HelpEntry> };

export const PAGE_HELP: Record<string, PageHelp> = {
  "/dashboard": {
    title: "Overview",
    about: "Your starting point each day: the key numbers for every part of the app and what needs attention.",
    steps: [
      "Start with Needs attention, just under the four figures at the top. It lists what is overdue or stuck today.",
      "Click Daily checklist at the top of the page to open today's list.",
      "Each strip shows one area's key figures. Click a figure or the strip's button to open that page.",
      "The four figures at the top open Rent, the arrears list in Tenant money and Accounts.",
      "Use the property box at the top to see one property instead of all of them. Type a name or town to find it. The app remembers your choice.",
      "Recent invoice payments shows what came in and went out against invoices in Xero in the last 14 days. Pick a company to see its list, and click a name to open the invoice in Xero. If a company had none, it shows the last one.",
    ],
    tips: ["Figures refresh on their own every few minutes. You don't need to reload the page.", "Telleroo balance shows what is in Telleroo, what is waiting for approval and any top up needed. Click a figure to open Pay runs.", "Revenue trend shows Xero's figures. A red note under it means suppliers were paid through Telleroo for invoices not yet in Xero, so the real profit is lower."],
  },
  "/properties": {
    title: "Properties",
    about: "Every property in COHO, with how many rooms are let, compliance and open actions, plus the Smoobu apartments for Stays.",
    steps: [
      "Check the four figures at the top. Click Open actions or Compliance out of date to work through them.",
      "Search, pick tags or turn on Actions only to narrow the list. Switch between cards and a list with the buttons on the right.",
      "In the list, click a column heading such as Rooms let to sort by it.",
      "Click a property to see its tenancies, rent, ownership and certificates.",
      "Use New property for a property that isn't in COHO yet, and add it in COHO too.",
    ],
    tips: ["Picking a property in the top bar shows just that one here. Choose All properties to see them all again."],
  },
  "/property-aliases": {
    title: "Property aliases",
    about: "Teaches the app how suppliers write property and company names on their invoices, so bills are coded to the right place.",
    steps: [
      "Spellings: click Add alias, type the name as the supplier writes it, and pick the property it means.",
      "Bill line answers are saved when you answer a held bill line on Supplier bills > Bill coding.",
      "Company names: add how a company's name appears on invoices (for example \"EDJ Investments Ltd\" for EDJ Investments).",
    ],
    tips: ["Once saved, an alias is used for every future bill. You don't need to answer the same question twice."],
  },
  "/checklist": {
    title: "Daily checklist",
    about: "The office's shared list of daily jobs. It starts fresh every morning.",
    steps: [
      "Work down the list and tick each step once it's done.",
      "Use the link on a step to jump to the page where the work is done.",
      "Add a note when you tick if something needs explaining, then choose Save and tick.",
    ],
    tips: ["Everyone sees the same list, so a tick shows the whole office the job is done."],
  },
  "/messages": {
    title: "Messages",
    about: "WhatsApp and Smoobu guest messages in one place, so nothing gets missed.",
    steps: [
      "WhatsApp lists the newest chats first. Use Waiting, Main number or Ed's number to narrow the list.",
      "Each WhatsApp chat shows what they last wrote, with our reply underneath, and a tag for which of our numbers it's on: Main (07418 605601) or Ed's (07732 727119, in blue).",
      "To answer a WhatsApp chat on the main number, click Reply, type your message and click Send. You can only reply here within 24 hours of the guest's last message.",
      "Your WhatsApp reply shows straight away: Sending…, then ✓ Sent, ✓✓ Delivered and ✓✓ Read. If it says Check WhatsApp on the phone, look there before trying again, as it may already have gone.",
      "To answer a Smoobu guest, click Reply under their conversation. The latest messages load from Smoobu; type your reply and click Send, and Smoobu passes it on through Airbnb, Booking.com or email.",
    ],
    tips: [
      "Over 24 hours since their last WhatsApp message, or a chat on Ed's number? Reply on the phone.",
      "If the guest or a colleague writes while you're typing a Smoobu reply, it isn't sent: read the new messages first, then send again if you still need to.",
      "TEST MODE at the top means replies are checked but not sent, so the guest gets nothing.",
      "A chat that ends with a reaction, an emoji or a thanks is marked No reply needed, and chats on Ed's number are marked Ed answers. Neither counts as waiting.",
    ],
  },
  "/leads": {
    title: "Leads",
    about: "Every enquiry, lead and partner, with the date to follow each one up.",
    steps: [
      "Check Possible leads from WhatsApp. Click Add as lead for real enquiries (the form fills in their name, number and what they asked for), or Not a lead for anyone else.",
      "Click Add lead when an enquiry comes in some other way. The follow-up date starts as today; change it if needed.",
      "Open the Due view each day and contact everyone listed.",
      "Use the WhatsApp, Call or Email links under their contact details. Then click Contacted, or click the name to update the status and next follow-up date.",
      "Won or closed leads move to Previous, so you can come back to them later.",
    ],
    tips: ["WhatsApp suggestions are rated by AI and can be wrong. Read the message before adding a lead.", "A lead marked No date set never shows under Due a follow-up. Give it a date."],
  },
  "/calendar": {
    title: "Calendar",
    about: "What's coming up across the properties: COHO actions, repairs, viewings and move-ins, tenancy ends and certificate expiries, plus free Stays apartments each night. All times are UK time.",
    steps: [
      "Choose Calendar, Daily agenda or Event log at the top.",
      "Each kind of event has its own colour. Use Type to show just one kind, for example Tenancy ends or Certificate expires.",
      "Click a day to see what's on it. Each event has a link to open it in Actions, Maintenance, Occupancy or Compliance.",
      "The bed pill on each day shows how many Stays apartments are free that night. The day panel lists them with prices.",
      "Use Book a viewing or Report maintenance at the top for anything new.",
    ],
    tips: ["Use the property picker at the top to see one property only.", "Tenancy ends and certificate expiries come from the Occupancy and Compliance pages, so they match what those pages show."],
  },
  "/occupancy": {
    title: "Occupancy",
    about: "Which properties and rooms are let, which are empty and what's changing, from COHO.",
    steps: [
      "Check the figures at the top: Let, Vacant, Moving in, Ending, Rent reviews due and the monthly rent roll. Click one to show just those.",
      "Vacant units show how long they've been empty. Check any that have been empty a long time or say No rent set. A unit marked Used for Stays has no tenancy in COHO but is let through Smoobu.",
      "Use Tenancy type to show fixed-term, becoming-periodic or periodic tenancies.",
      "Click a property's name to see its rooms, tenants and certificates.",
    ],
    tips: ["The dot next to a tenant is green when they use the COHO tenant app and amber when they don't. Hover over it for more."],
  },
  "/stays": {
    title: "Stays",
    about: "Serviced accommodation bookings from Smoobu for today and the next 7 days.",
    steps: [
      "Check Today and tomorrow first: check-ins, check-outs and same-day changeovers.",
      "A guest who isn't ready (ID, payment or deposit) shows the first missing item.",
      "Use Changeovers this week to plan cleaning.",
      "Change bookings, prices or messages in Smoobu. This page only reads them.",
    ],
    tips: ["Unpaid only shows on direct bookings. Airbnb and Booking.com take the guest's payment themselves, so those say Paid via the channel.", "Today and tomorrow lists only apartments with a check-in or check-out. Click Show every apartment to see the rest."],
  },
  "/performance": {
    title: "Performance",
    about: "How the HMO lettings and Stays apartments are doing: rent roll, rent paid on time, occupancy and nightly rates.",
    steps: [
      "Compare this month's rent roll with the rent you'd collect with every unit let.",
      "Check rent paid on time and days late against last month to spot tenants who need chasing.",
      "Scroll down for Stays: nights booked, nightly rate and the next 30 nights.",
      "Use the property picker to see one property, or Export (CSV) to take the figures away.",
    ],
    tips: [
      "Vacant units with no rent set in COHO, and units used for Stays, are left out of the fully let figure. The card says which.",
      "A satisfaction score from fewer than 5 tenants isn't coloured, because it's too few to rely on.",
    ],
  },
  "/compliance": {
    title: "Compliance",
    about: "Certificates, safety tests and licences for every property, from COHO.",
    steps: [
      "Start with Expired, then Due in 30 days. Click a figure at the top to list those items.",
      "Deal with properties marked Tenant in first: someone is living there.",
      "Check Properties to set up in COHO: nothing at all is recorded for these.",
      "Book the renewal. When it's done, click Add on the row, enter the date (and expiry), attach the certificate, then Check before saving and Save to COHO.",
      "The red number in the sidebar is how many items have expired.",
    ],
    tips: ["Only named staff can add records. COHO can't delete one, so read the summary before saving.", "Use Export (CSV) to share the list with a contractor or landlord.", "Use the category buttons, such as Fire Safety, to narrow the list."],
  },
  "/actions": {
    title: "Actions",
    about: "COHO's to-dos for properties, tenancies, onboarding and viewings.",
    steps: [
      "Start with Overdue: click it to list only the overdue actions.",
      "Pick a category, such as Tenancy, to narrow the list.",
      "Click an action to change its status, assign it to someone or snooze it.",
      "Mark it done once the job is finished. COHO is updated too.",
    ],
    tips: [
      "Repair reminders are on the Maintenance page, next to their job.",
      "COHO's reminders to add or renew certificates and safety tests are on the Compliance page. Search here still finds them.",
      "Rent review actions show the current rent and past reviews. Named staff can click Record rent review, enter the rent after the review (keep it the same if it isn't changing) and, if it changes, the date the new rent starts. COHO closes the action itself. It doesn't send the tenants' notice of a rent increase.",
      "Review application form actions list every applicant on the onboarding with their form status, job, income and documents (click a document to open it). Accept or reject the forms in COHO: the app can't do that part.",
      "Inspection Due and certificate reminders have an Add button (named staff only): enter the date, attach the report or certificate, check the summary and save. COHO closes the reminder itself.",
      "Right to Rent actions have an Add right to rent check button (named staff only). Choose the tenant, document and result, attach the scan, then click Check before saving and Save to COHO. COHO closes the action itself. A check can't be deleted, so read the summary first.",
    ],
  },
  "/maintenance": {
    title: "Maintenance",
    about: "Repair jobs from COHO, with their reminders.",
    steps: [
      "Start on Tenant repairs. The oldest open jobs are at the top.",
      "Click a figure, such as Open over 30 days, to see only those jobs.",
      "Click Manage to update a job, or mark it complete when the work is done.",
      "Click New issue when a tenant reports a repair.",
    ],
    tips: [
      "Safety checks are COHO's own fire alarm, lighting, CO and inspection jobs. Their certificates are also on the Compliance page.",
      "The age turns amber after 14 days and red after 30.",
    ],
  },
  "/rent": {
    title: "Rent",
    about: "Rent invoiced in COHO and the money that came into the bank.",
    steps: [
      "The figures at the top are this month: rent due, collected, unpaid now and management fees.",
      "Click Unpaid now to list every unpaid rent invoice.",
      "Check the Bank feed tab: some unpaid rent may already be in the bank, waiting to be matched in COHO.",
      "Use the property and owner boxes to see one property or one landlord.",
    ],
    tips: ["Tenant and holding deposits are listed as Deposit and aren't counted as rent."],
    tabs: {
      bank: {
        title: "Rent · Bank feed",
        about: "Payments received in the bank and whether each is matched to a tenant's rent.",
        steps: [
          "Start with Possible rent: payments that look like a tenant's overdue rent.",
          "Then check Likely not rent: money from companies, card payments, invoices or deposits. If it isn't rent, mark it Excluded in COHO so it stops showing as unmatched.",
          "Click Add to COHO actions to put those suggestions on COHO's to-do list.",
          "Match the payment in COHO (Transactions > Reconcile transactions). Open How to find it in COHO on the suggestion for the filters to type in. The app ticks it off once COHO shows it matched.",
        ],
        tips: ["Rent can only be matched in COHO. The app suggests matches, so nothing is counted twice."],
      },
    },
  },
  "/receivables": {
    title: "Owed to us",
    about: "Unpaid sales invoices for all five companies, with follow-ups and payment reminders.",
    steps: [
      "Sort by priority to see who to chase first.",
      "Click an invoice to add a follow-up note, such as \"promised to pay Friday\".",
      "Use Send reminder to email the customer a payment reminder.",
      "Reminders sent shows every reminder and when it went out.",
    ],
    tips: ["While reminders are in test mode, they go to the office address, not the customer.", "If a customer has unused credit in Xero (a credit note, overpayment or prepayment), it shows under their name. Apply it to their invoice in Xero first; automatic reminders wait until you do."],
  },
  "/bills": {
    title: "Supplier bills",
    about: "Supplier bills from the moment they're emailed in until they're paid.",
    steps: [
      "Inbox and For review: bills emailed to accounts@ and any that need a person to look at them.",
      "Bill coding: say which property a bill is for when the app can't tell.",
      "To approve: check draft bills from Xero and approve them here.",
      "To pay and Pay runs: choose which approved bills to pay through Telleroo.",
      "Alerts: price, bank-detail and spending changes to check.",
      "The Xero figures update every 30 minutes in the working day; the top of the page says when. Click Refresh from Xero if you've just changed something in Xero.",
    ],
    tabs: {
      inbox: {
        title: "Supplier bills · Inbox",
        about: "Every email to accounts@ that the intake check looked at.",
        steps: [
          "Check that each invoice was saved, and open its link if needed.",
          "Passed invoices that aren't paid yet have two buttons under Accounts. Send to Dext forwards the email with its attachments to the company's Dext and tags it Dext. Press To send to Dext to see only the invoices that haven't gone yet.",
          "Add to pay run tags the invoice email Red and ticks the bill for you in New pay run once it's in Xero. You can send it to Dext at the same time. To take it out again, press the wallet button.",
          "Under Accounts you can also see where the bill is in Xero: not in Xero yet, draft, awaiting approval, approved or paid. Awaiting approval opens To approve; the others open the bill in Xero. A bill paid in the last 14 days shows the day it was paid (hover to see the bank account).",
          "Bounced and Sent for review show only invoices still waiting. Once the email is tagged Red, Telleroo or paid, or sent to Dext, the invoice moves to Resolved.",
          "Use Clear all to tidy away emails that weren't invoices.",
          "Anything the check wasn't sure about goes to For review.",
          "The Accounts column shows the team's tags on each email: Not validated, Validated (Red), In Telleroo or Paid. Use the tag menu to see, say, invoices not validated yet. A blue company tag shows underneath, e.g. \"For EDJ Investments\".",
        ],
        tips: ["The mail button opens the email itself in accounts@, so you can tag it there.", "Each company's Dext email address is under Dext addresses; only approvers can change them."],
      },
      review: {
        title: "Supplier bills · For review",
        about: "Bills the intake check couldn't handle on its own.",
        steps: [
          "Open each one and read the reason it was held.",
          "Fix it (for example, add the bill in Xero), then resolve it here with Mark done or Dismiss.",
          "You don't need to tick off ones already dealt with in accounts@: once the email is forwarded to Dext, or tagged Red, Telleroo or paid, it leaves this list by itself.",
          "\"Payment request\" means a supplier wants paying by bank transfer before they invoice (a pro-forma). Check it, pay it if agreed, and add the invoice in Xero when it comes.",
          "\"Already paid by card\" means the money has gone. Download the invoice from the link, send it to Dext marked paid, and it leaves this list once Xero has the bill. After a week it shows on the Overview under Needs attention.",
        ],
      },
      approve: {
        title: "Supplier bills · To approve",
        about: "Bills that are still a draft or awaiting approval in Xero, checked and approved from here.",
        steps: [
          "Read the checks on each bill. Red notes stop it being approved here; orange notes are worth a look. A bill tagged paid in accounts@ is approved in Xero instead, where you record the payment.",
          "Open the bill in Xero or the invoice email if anything looks wrong.",
          "Tick the bills that are right and click Approve. Live, you confirm the list first; they're approved in Xero and the invoice email is tagged Red.",
          "Approved bills move into New pay run on the Pay runs tab, even when there's no invoice email in accounts@ (it shows who approved it).",
        ],
        tips: [
          "Only the people named as approvers can approve, and only the people named to set the limit can change it. In test mode nothing changes in Xero, so it's safe to try.",
          "If a bill changed in Xero after you opened the page, it's skipped. Reload and check it again.",
        ],
      },
      coding: {
        title: "Supplier bills · Bill coding",
        about: "Bills read from Xero and coded to a property, or held for an answer.",
        steps: [
          "Look at bills waiting for an answer.",
          "Pick the property (or overhead) each held line is for.",
          "Your answer is remembered, so the same line is coded automatically next time.",
          "A bill addressed to a different company from the one it's in, or to Group Ltd, Development Consultancy or Simply Setup, is held and not coded. Move it to the right company in Xero, or code it by hand if it belongs where it is.",
          "A bill is also held when its VAT rate or account code isn't clear. Put them right on the bill in Xero and the app checks it again.",
          "In Xero lists the invoices from accounts@ that are already in Xero, with their company and status (draft, awaiting approval, approved or paid). The list is matched with Xero every morning at 9am. If an invoice shows Add amount, its total couldn't be read: click it and type the total from the invoice. Click Show not found for the ones still to enter.",
          "Draft bills shows the draft the app would create in Xero for each passed invoice that isn't there yet: the company, the supplier and the account code for each line. It waits a day so Dext goes first. Click Show held for the ones to add by hand. In test mode, Test now asks n8n to check each one in Xero without creating anything; once it's live, ready drafts are created every hour on weekdays (still to be approved in Xero) and the invoice email is tagged XERO plus the company (HH Ltd, EDJ Investments).",
        ],
      },
      pay: {
        title: "Supplier bills · To pay",
        about: "Open supplier bills for all five companies in Xero.",
        steps: [
          "Sort by priority to see which bills are most urgent.",
          "Easiest way to pay: go to Pay runs and click New pay run.",
          "Or tick approved bills here and click Telleroo file (bill approvers only).",
        ],
      },
      payruns: {
        title: "Supplier bills · Pay runs",
        about: "Pay suppliers through Telleroo and follow each pay run until it's paid.",
        steps: [
          "Click New pay run. Four figures sort every unpaid bill: Ready to pay, Approve in Xero (drafts and bills awaiting approval), Needs a check, and Left out. Click one to see those bills and what to do.",
          "Bills ready to pay and due in the next 7 days are already ticked. Untick any you don't want, tick any others, and read any orange notes (such as new bank details or a possible duplicate).",
          "Each bill shows Business or Person: how Telleroo treats the payee. The app picks it (the same as last time for that supplier); click it to change.",
          "Check the total. The app shows what's in Telleroo, what's waiting for approval there, and how much to top up.",
          "Click Send to Telleroo (or Approve and send, if some bills aren't approved in Xero yet: they're approved in the same click). Businesses and people go as two pay runs, waiting for approval in Telleroo. The invoice emails are tagged Red and Telleroo for you.",
        ],
        tips: [
          "Only bills in Xero can be paid. An invoice added from the Inbox waits under Needs a check (Not in Xero) until Dext or someone enters the bill in Xero; then it moves up and is ticked. Open \"Which bills are listed here?\" in New pay run for the full rules.",
          "Only the named approvers can send a pay run, download the file or approve bills in Xero from here. If an invoice under Needs a check shows Add amount, type the total from the invoice.",
          "Nothing is paid until someone approves the pay run in Telleroo.",
          "The Telleroo balance panel also shows In Xero: Telleroo's account in Xero. Red means the two differ, usually Telleroo payments not yet matched in Xero. Click it to open Accounts.",
          "Send to Telleroo starts in test mode: it shows what it would send and sends nothing. An approver switches it to live next to the button.",
          "If Telleroo rejects a payment (for example a payee name it doesn't accept), that bill is left out of the pay run and can go in the next one.",
          "If a pay run shows Failed, open \"Sent from the app\" and click Try again: it can't make the pay run twice. Don't tick its bills again instead.",
          "A bill already in an earlier file can only be paid again after you tick that you've checked it hasn't been paid.",
          "Bank details that two people have checked, or that Telleroo has paid before, are fine. New bank details show an orange warning, even when they match the invoice, because a fake invoice would match too: phone the supplier before approving in Telleroo. If they differ from the invoice, the bill is held: phone the supplier on a number you already have.",
          "If a bill's total in Xero isn't the invoice's total, it is held under Needs a check. Open the invoice and correct the bill in Xero. If Xero is right and the app misread the invoice, pay it by hand in Telleroo.",
          "Bills tagged Telleroo, Green or Already Paid are under Left out, so nothing is paid twice. If Xero still shows one unpaid, record the payment in Xero or fix the tag.",
        ],
      },
      alerts: {
        title: "Supplier bills · Alerts",
        about: "Changes the daily check found in supplier bills: prices, bank details and spending.",
        steps: [
          "High alerts come first, 50 at a time. For new bank details, phone the supplier on a number you already hold, click Phone check and save it.",
          "A second person then clicks Approve bank, reads your check and approves it. Until then, pay runs warn about these details.",
          "For price or spending alerts, check the bill, then resolve or ignore it with a short note.",
        ],
        tips: ["Two different people are always needed: you can't approve your own phone check. Bank detail alerts can't be resolved or ignored."],
      },
    },
  },
  "/accounts": {
    title: "Accounts",
    about: "The month-end view of the five Xero companies: what still needs reconciling or fixing before the month can be closed.",
    steps: [
      "Work through the Month-end checklist from top to bottom.",
      "Use the Company scorecard to see which company is behind.",
      "Stripe and PayPal should fall to about £0. Telleroo always holds money, so instead its balance in Xero should match the balance in Telleroo. A gap means payments or top-ups aren't in Xero yet.",
      "Paid through Telleroo shows what each company paid suppliers through Telleroo that month. Check those bills are marked paid in Xero.",
      "In Profit & loss, a red line under a company shows Telleroo payments for invoices with no bill in Xero. Those costs are missing from Xero's profit, so send the invoices to Dext.",
      "Reconcile any bank lines it lists in Xero, then come back to check. Click Refresh from Xero at the top to see your changes sooner (the figures otherwise update every 30 minutes).",
    ],
    tips: ["The Xero connection is now under Settings in the sidebar."],
  },
  "/settings": {
    title: "Settings",
    about: "One place to see what the app is connected to and to change how bills, payments and reminders work.",
    steps: [
      "Check Xero connection at the top. It should say all five companies are connected.",
      "If it isn't, someone who approves bills clicks Connect Xero, signs in to Xero and ticks all five companies.",
      "Other connections shows COHO, Smoobu, Telleroo and the rest. Anything marked Not set up is changed in Replit Secrets by whoever manages the app.",
      "Use Payments and bills and Reminders and pop-ups to change who approves bills, how bills go to Telleroo, draft bills, bill coding and reminders.",
    ],
    tips: ["Every change here is saved with your name in the audit log.", "Only bill approvers can switch anything between test and live, or turn automatic reminders on or off. The approval limit can only be changed by the people named to set it."],
  },
  "/owner-statements": {
    title: "Owner statements",
    about: "Monthly statements for serviced-accommodation landlords, from Rental Ninja, with whether each landlord has been paid in Xero.",
    steps: [
      "Pick the month. The top figures compare it with the month before.",
      "Look at the Check column first. Not split yet and Doesn't add up mean the statement needs fixing in Rental Ninja before anyone is paid.",
      "Click a landlord to see each payout: the landlord, Hinkley's fee, housekeeping and any costs taken off.",
      "Check each statement's payment: paid, billed, due soon or not in Xero. For Not in Xero yet, add the bill or payment in Xero.",
      "Check payment or Check bill means only the amount matches, not the landlord's name. Open it in Xero to make sure it went to the right person.",
    ],
    tips: ["Statements that aren't split yet are left out of Due to landlords and Hinkley fees, so those figures will rise once they're split."],
  },
};

// Pages reached from a link with an id, such as /properties/123.
const PREFIX_HELP: Record<string, HelpEntry> = {
  "/properties/": {
    title: "Property",
    about: "Everything about one property: rooms, tenants, actions and compliance.",
    steps: ["Scroll through the sections for this property.", "Use the links to open the matching COHO or Xero record."],
  },
};

export function helpFor(path: string, tab: string | null): HelpEntry | null {
  const page = PAGE_HELP[path];
  if (page) return (tab && page.tabs?.[tab]) || page;
  const prefix = Object.keys(PREFIX_HELP).find((key) => path.startsWith(key));
  return prefix ? PREFIX_HELP[prefix] : null;
}
