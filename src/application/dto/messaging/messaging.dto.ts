import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

import { REACTIONS, Reaction } from '@domain/messaging/MessageReaction.entity';

// null removes the caller's reaction.
export class ReactDto {
  @IsOptional()
  @IsIn(REACTIONS)
  emoji: Reaction | null;
}

// Text, a photo (an upload URL from POST /api/upload), or both.
export class SendMessageDto {
  @IsOptional()
  @IsString()
  @Length(0, 2000)
  body?: string;

  @IsOptional()
  @Matches(/^\/api\/uploads\/[0-9a-f-]{36}\.webp$/)
  image_url?: string;
}

// Required on first contact about an adoption listing (see MessagingService.start).
export class AdoptionApplicationDto {
  @IsIn(['house', 'flat'])
  housing: 'house' | 'flat';

  @IsBoolean()
  has_yard: boolean;

  @IsBoolean()
  renting: boolean;

  @IsOptional()
  @IsBoolean()
  landlord_ok?: boolean;

  @IsBoolean()
  has_children: boolean;

  @IsOptional()
  @IsString()
  @Length(0, 300)
  other_pets?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  experience?: string;

  @IsInt()
  @Min(0)
  @Max(24)
  hours_alone: number;
}

export class StartConversationDto {
  @IsString()
  @Length(1, 2000)
  body: string;

  @IsUUID()
  listing_id: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AdoptionApplicationDto)
  application?: AdoptionApplicationDto;
}
