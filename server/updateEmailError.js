/**
 * Maps a Supabase Auth error from `auth.admin.updateUserById` to the HTTP
 * response of POST /api/update-user-email. A duplicate email gets a clear
 * 409; every other error keeps the previous 400 + raw message.
 */
export function updateEmailErrorResponse(error) {
  const message = error?.message || '';
  const isDuplicate =
    error?.code === 'email_exists' || /already (been )?registered/i.test(message);

  if (isDuplicate) {
    return { status: 409, error: 'Ese correo ya está en uso por otra cuenta.' };
  }
  return { status: 400, error: message };
}
