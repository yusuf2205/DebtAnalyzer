import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { DataQualityService } from './dataquality.service';

const key = z.object({ identityKey: z.string().min(1).max(1000), code: z.string().min(1).max(50) });

@Controller('data-quality')
export class DataQualityController {
  constructor(private svc: DataQualityService) {}

  @Get() @RequirePermission('import.view')
  overview() { return this.svc.overview(); }

  @Get('summary') @RequirePermission('import.view')
  summary() { return this.svc.summary(); }

  /** Выбрать валюту для строки без валюты — договор создаётся сразу (поэтому нужно право сохранять импорт). */
  @Post('currency') @RequirePermission('import.commit')
  fixCurrency(@Body() body: unknown, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const d = parse(z.object({ batchId: z.string().uuid(), rowNumber: z.number().int().positive(), currency: z.enum(['USD', 'UZS', 'RUB', 'EUR']) }).strict(), body);
    return this.svc.fixCurrency(d, u, ip);
  }

  @Post('ack') @RequirePermission('import.run')
  ack(@Body() body: unknown, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    return this.svc.ack(parse(key.extend({ note: z.string().max(500).optional() }).strict(), body), u, ip);
  }

  @Post('unack') @RequirePermission('import.run')
  unack(@Body() body: unknown, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    return this.svc.unack(parse(key.strict(), body), u, ip);
  }
}
