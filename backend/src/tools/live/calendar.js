import { google } from 'googleapis';
import { env } from '../../config/env.js';
import { getAuthorizedGoogleClient } from '../../integrations/googleAuth.js';
import { throwIfAborted, withExternalRetry } from '../../integrations/httpRetry.js';

export async function createEvent(
  { title, startIso, endIso, description = '' },
  {
    signal,
    authClient,
    calendarApi,
    calendarId = env.GOOGLE_CALENDAR_ID
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const calendar = calendarApi || google.calendar({ version: 'v3', auth });

  const res = await withExternalRetry(
    () =>
      calendar.events.insert(
        {
          calendarId,
          requestBody: {
            summary: title,
            description,
            start: { dateTime: startIso },
            end: { dateTime: endIso },
            reminders: {
              useDefault: false,
              overrides: [
                { method: 'email', minutes: 1440 },
                { method: 'popup', minutes: 60 }
              ]
            }
          }
        },
        { signal }
      ),
    { signal }
  );

  return {
    eventId: res?.data?.id || '',
    eventLink: res?.data?.htmlLink || '',
    title,
    startIso,
    endIso
  };
}
