import type { EntityManager } from 'typeorm';
import type { EmployeeWallet } from '../../domain/entities/employee-wallet.entity';

export const WALLET_PORT = Symbol('WALLET_PORT');

/**
 * Cross-module wallet seam (OMC). Tasks/HR call this instead of WalletService.
 * PAC / lock ordering stay inside WalletService.
 */
export interface WalletPort {
  moveToPayable(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet>;

  addToPayableBalance(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet>;

  getOrCreateWalletWithManager(manager: EntityManager, userId: string): Promise<EmployeeWallet>;

  resetPayableBalance(manager: EntityManager, userId: string): Promise<EmployeeWallet>;

  refundPayableBalance(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet>;
}
