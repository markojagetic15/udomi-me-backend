import { IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { REPORT_REASONS, ReportReason } from '@domain/report/Report.entity';

export class AdoptListingDto {
  @IsOptional()
  @IsString()
  @Length(0, 2000)
  adoption_story?: string;

  // Someone who messaged about the pet (see GET /listings/:id/adopters).
  @IsOptional()
  @IsUUID()
  adopter_id?: string;
}

export class AdopterUpdateDto {
  @IsString()
  @Length(3, 1000)
  text: string;

  @IsOptional()
  @IsString()
  @Length(1, 200)
  image_url?: string;
}

export class ReportListingDto {
  @IsIn(REPORT_REASONS)
  reason: ReportReason;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  details?: string;
}
