# Booking module convention

When booking workflows are approved, use this structure for the module.

| File                     | Responsibility                                                                 |
| ------------------------ | ------------------------------------------------------------------------------ |
| `bookings.routes.ts`     | Declare Express routes and attach middleware.                                  |
| `bookings.validation.ts` | Validate request input with Zod.                                               |
| `bookings.controller.ts` | Translate validated HTTP input into service calls and return API responses.    |
| `bookings.service.ts`    | Coordinate domain rules, transactions, and persistence calls.                  |
| `bookings.model.ts`      | Own PostgreSQL queries and row mapping.                                        |
| `bookings.types.ts`      | Define shared module interfaces and types that schemas do not already express. |

Typical request flow is route → validation → controller → service → model. Mount the router under `/api/v1` once the endpoints are approved.
