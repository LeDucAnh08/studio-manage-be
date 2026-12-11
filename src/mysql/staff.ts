import { classStudentRoutes } from './staffData';
import { financeRoutes } from './staffFinance';
import { scheduleRoutes } from './staffSchedules';

/** Existing staff URL contracts, composed without Mongo-backed controllers. */
export function staffRoutes() {
  return { ...classStudentRoutes(), ...financeRoutes(), schedules: scheduleRoutes() };
}
