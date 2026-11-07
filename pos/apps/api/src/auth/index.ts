export {
  AuthService,
  type AuthDeps,
  type AuthPolicy,
  type StaffPrincipal,
  type WsPrincipal,
} from './service';
export {
  DEVICE_TOKEN_HEADER,
  bearer,
  installAuth,
  requireDevice,
  requireStaff,
  type AuthRouteConfig,
} from './plugin';
