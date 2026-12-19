# Dental Clinic Platform

A booking website and CRM for a dental clinic. Patients book online in four steps, and the clinic manages contacts, treatment deals, tasks and follow-ups from one admin panel.

Google Calendar stays the single source of truth for appointments: free slots come from the doctor's calendar and every booking becomes a calendar event.

![Clinic website](screenshots/website-home.png)

## What it does

- **Public website:** clinic information, online booking, cancellation, and a contact form with spam protection
- **CRM:** contacts, pipelines on a kanban board, deals and treatment plans, tasks, inquiries inbox, notifications
- **Automations:** a visual builder for workflows such as 6-month recall, no-show follow-up and feedback requests
- **Reports:** ready-made reports plus a custom report builder
- **Admin:** users, roles and permissions, audit log, CSV import and export, backups

It is self-hosted and uses no paid services apart from Google Calendar. It was tested with 500,000 contacts and still responds in under a second.

## Tech

Node.js, Express 5, TypeScript, React 19, Vite, Tailwind CSS, SQLite or PostgreSQL, Google Calendar API, Vitest.

## Screenshots

| | |
|---|---|
| ![Booking](screenshots/booking-wizard.png) | ![Automations](screenshots/automations.png) |

## About this repository

The full source is private. This repository holds a selection of the code. A demo is available on request.

| File | What it shows |
|---|---|
| `automation-engine.ts` | Runs workflows: triggers, conditions, waits and actions |
| `deals-service.ts`, `contacts-service.ts` | Business rules for deals and contacts |
| `reports-service.ts` | Report queries that stay fast on large data |
| `auth-service.ts` | Login, sessions and permissions |
| `db-schema.ts` | Database schema shared by SQLite and PostgreSQL |
| `api-test-suite.ts` | API tests |
| `Book.tsx` | The 4-step booking wizard |
| `DealsBoard.tsx`, `Dashboard.tsx` | Kanban board and CRM dashboard |
