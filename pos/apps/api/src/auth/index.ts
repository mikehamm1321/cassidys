export { AuthService, type AuthDeps, type AuthPolicy, type StaffPrincipal } from './service';
export {
  DEVICE_TOKEN_HEADER,
  installAuth,
  requireDevice,
  requireStaff,
  type AuthRouteConfig,
} from './plugin';
