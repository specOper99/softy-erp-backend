import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString } from 'class-validator';
import { CombinedPaginationDto } from '../../../../common/dto/combined-pagination.dto';
import { ContractType } from '../../domain/enums/contract-type.enum';

export class ProfileFilterDto extends CombinedPaginationDto {
  @ApiPropertyOptional({ description: 'Filter by department' })
  @IsOptional()
  @IsString()
  department?: string;

  @ApiPropertyOptional({ enum: ContractType, description: 'Filter by contract type' })
  @IsOptional()
  @IsEnum(ContractType)
  contractType?: ContractType;

  @ApiPropertyOptional({ description: 'Search in employee name, job title, phone or email' })
  @IsOptional()
  @IsString()
  search?: string;
}
