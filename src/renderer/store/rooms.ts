import { create } from 'zustand';
import type { Room, RoomLoad, RoomMessage } from '../../shared/models';

interface RoomsState {
  rooms: Room[];
  /** Each room's issues in flight against its limit, and its queue, by room id. */
  load: Record<string, RoomLoad>;
  setRooms(rooms: Room[]): void;
  setLoad(load: RoomLoad[]): void;
  /** The majordomo's latest message about each room, by room id; null until loaded. */
  messages: Record<string, RoomMessage> | null;
  setMessages(messages: RoomMessage[]): void;
}

export const useRooms = create<RoomsState>((set) => ({
  rooms: [],
  load: {},
  setRooms: (rooms) => set({ rooms }),
  setLoad: (load) => set({ load: Object.fromEntries(load.map((l) => [l.roomId, l])) }),
  messages: null,
  setMessages: (messages) => set({ messages: Object.fromEntries(messages.map((m) => [m.roomId, m])) }),
}));
