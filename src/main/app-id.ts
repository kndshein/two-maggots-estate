// The app's identity on Windows. Shared by forge.config.mts (installer) and
// main (notifications), because they must agree.

/** Squirrel installs to %LOCALAPPDATA%\<this>. */
export const SQUIRREL_NAME = 'two_maggots_estate';
/** The packaged executable, without `.exe`. */
export const EXE_NAME = 'two-maggots-estate';

/**
 * The Application User Model ID Windows ties notifications to. Installed, it
 * must match the Start Menu shortcut Squirrel makes, so that clicking a
 * notification starts this app (which then hands over to the copy already
 * running). Under `npm start` there's no shortcut, so clicks can't come back.
 */
export function appUserModelId(packaged: boolean): string {
  return packaged ? `com.squirrel.${SQUIRREL_NAME}.${EXE_NAME}` : 'com.twomaggotsestate.app.dev';
}
