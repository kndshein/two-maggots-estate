import { create } from 'zustand';
import type { Room } from '../../shared/models';

interface RoomsState {
  rooms: Room[];
  setRooms(rooms: Room[]): void;
}

export const useRooms = create<RoomsState>((set) => ({
  rooms: [],
  setRooms: (rooms) => set({ rooms }),
}));
