export type AppSubject = 'all' | 'Booking' | 'Client' | 'Invoice' | 'Payroll' | 'Profile' | 'Task' | 'User' | 'Webhook';
export type AppAction = 'manage' | 'create' | 'read' | 'update' | 'delete';

/** HTTP method → default CASL action for Roles↔CASL shadow comparisons. */
export function httpMethodToAction(method: string): AppAction {
  switch ((method || 'GET').toUpperCase()) {
    case 'POST':
      return 'create';
    case 'PUT':
    case 'PATCH':
      return 'update';
    case 'DELETE':
      return 'delete';
    default:
      return 'read';
  }
}
