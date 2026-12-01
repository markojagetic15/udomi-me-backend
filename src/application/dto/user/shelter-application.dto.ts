import { IsOptional, IsString, IsUrl, Length } from 'class-validator';

// Shown on a verified shelter's public profile. Both optional; empty clears.
export class ShelterDonationDto {
  @IsOptional()
  @IsString()
  @Length(0, 42)
  shelter_iban?: string;

  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  @Length(0, 300)
  shelter_donation_url?: string;
}

export class ShelterApplicationDto extends ShelterDonationDto {
  @IsString()
  @Length(2, 100)
  shelter_name: string;

  @IsString()
  @Length(2, 80)
  shelter_city: string;

  @IsString()
  @Length(20, 2000)
  shelter_description: string;

  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] })
  shelter_website?: string;

  @IsOptional()
  @IsString()
  @Length(6, 30)
  shelter_phone?: string;
}
