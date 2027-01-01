/** The list as last shown, sealed beside the device's own login. The page saves it, and an erase of the copy removes it. */
export const SAVED_LIST = "imsg.chatSnapshot.v1";
/** The daily ranking older builds sealed in the same place. Nothing writes it, and the first saved list removes it. */
export const RETIRED_RANKING = "imsg.todaySnapshot.v1";
