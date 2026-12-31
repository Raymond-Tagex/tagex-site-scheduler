// The one error the record stores throw (Airtable, and Postgres in its place): at.js turns it into an answer.
'use strict';

class AirtableError extends Error {
  constructor(status, body) {
    const msg = (body && body.error && (body.error.message || body.error.type)) || `HTTP ${status}`;
    super(msg);
    this.name = 'AirtableError';
    this.status = status;
    this.body = body;
  }
}

module.exports = { AirtableError };
